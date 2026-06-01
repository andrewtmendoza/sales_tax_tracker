const OFFLINE_STATUS_REQUEST = 'OFFLINE_STATUS';
const OFFLINE_REQUIRED_PATHS = ['/capture/'];

document.addEventListener('alpine:init', () => {
  Alpine.data('receiptCapture', () => ({
    db: null,
    online: navigator.onLine,
    offlineReadyState: 'checking',
    previewUrl: '',
    queuedCount: 0,
    status: 'Ready to capture a receipt.',
    syncing: false,
    uploadProgress: 0,
    activeUploadName: '',
    processingUpload: false,

    async init() {
      this.monitorOfflineReady();
      await this.refreshOfflineReady();
      try {
        this.db = await this.openDb();
        await this.refreshQueue();
      } catch (error) {
        this.status = 'Local storage is unavailable on this device.';
      }
      window.addEventListener('online', async () => {
        await this.resumeSyncIfPossible();
      });
      window.addEventListener('offline', () => {
        this.online = false;
        this.status = 'Offline. New captures will stay on this device.';
      });
      window.addEventListener('pageshow', () => {
        void this.resumeSyncIfPossible();
      });
      window.addEventListener('focus', () => {
        void this.resumeSyncIfPossible();
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void this.resumeSyncIfPossible();
      });
      if (this.online) await this.resumeSyncIfPossible();
    },

    monitorOfflineReady() {
      if (!('serviceWorker' in navigator)) {
        this.offlineReadyState = 'unavailable';
        return;
      }
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        void this.refreshOfflineReady();
      });
      window.setTimeout(() => {
        void this.refreshOfflineReady();
      }, 1500);
    },

    async refreshOfflineReady() {
      if (!globalThis.isSecureContext || !('serviceWorker' in navigator) || !('caches' in window)) {
        this.offlineReadyState = 'unavailable';
        return;
      }
      try {
        const report = await this.requestOfflineStatus();
        if (report) {
          this.offlineReadyState = report.offlineReady ? 'ready' : 'checking';
          return;
        }
        const matches = await Promise.all(this.offlineCoreAssets().map((path) => caches.match(path)));
        this.offlineReadyState = matches.every(Boolean) ? 'ready' : 'checking';
      } catch (error) {
        this.offlineReadyState = 'checking';
      }
    },

    async requestOfflineStatus() {
      const registration = await navigator.serviceWorker.ready;
      const worker = (
        registration.active
        || registration.waiting
        || registration.installing
        || navigator.serviceWorker.controller
      );
      if (!worker || typeof MessageChannel === 'undefined') return null;

      return new Promise((resolve, reject) => {
        const channel = new MessageChannel();
        const timeout = window.setTimeout(() => reject(new Error('offline status timeout')), 2000);

        channel.port1.onmessage = (event) => {
          window.clearTimeout(timeout);
          resolve(event.data ?? null);
        };

        worker.postMessage({ type: OFFLINE_STATUS_REQUEST }, [channel.port2]);
      });
    },

    offlineReadyText() {
      if (this.offlineReadyState === 'ready') return 'Offline ready';
      if (this.offlineReadyState === 'unavailable') return 'Offline mode unavailable';
      return 'Preparing offline mode...';
    },

    offlineCoreAssets() {
      return OFFLINE_REQUIRED_PATHS;
    },

    async resumeSyncIfPossible() {
      this.online = navigator.onLine;
      if (!this.online || this.syncing || !this.db) return;
      await this.refreshOfflineReady();
      await this.refreshQueue();
      if (this.queuedCount) await this.syncQueue();
    },

    openDb() {
      return new Promise((resolve, reject) => {
        const request = indexedDB.open('salt-helper-receipts', 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('queue')) {
            db.createObjectStore('queue', { keyPath: 'hash' });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    },

    tx(mode) {
      return this.db.transaction('queue', mode).objectStore('queue');
    },

    requestToPromise(request) {
      return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    },

    getCookie(name) {
      const cookies = document.cookie ? document.cookie.split('; ') : [];
      for (const cookie of cookies) {
        const [key, ...valueParts] = cookie.split('=');
        if (key === name) return decodeURIComponent(valueParts.join('='));
      }
      return '';
    },

    csrfToken() {
      return this.getCookie('csrftoken');
    },

    async handleFile(event) {
      const file = event.target.files[0];
      if (!file) return;
      if (this.previewUrl) URL.revokeObjectURL(this.previewUrl);
      this.previewUrl = URL.createObjectURL(file);
      const queueId = this.queueId();
      await this.saveRecord({
        hash: queueId,
        file,
        name: file.name || `${queueId}.jpg`,
        type: file.type || 'image/jpeg',
        size: file.size,
        createdAt: new Date().toISOString(),
      });
      event.target.value = '';
      await this.refreshQueue();
      if (!this.online) {
        this.status = 'Offline. New captures will stay on this device.';
        return;
      }
      this.status = 'Saved locally. Sync will run while this screen is open.';
      await this.syncQueue();
    },

    queueId() {
      if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
      return `queued-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    },

    async saveRecord(record) {
      await this.requestToPromise(this.tx('readwrite').put(record));
    },

    async records() {
      return this.requestToPromise(this.tx('readonly').getAll());
    },

    async removeRecord(hash) {
      await this.requestToPromise(this.tx('readwrite').delete(hash));
    },

    async refreshQueue() {
      const records = await this.records();
      this.queuedCount = records.length;
    },

    resetUploadState() {
      this.uploadProgress = 0;
      this.activeUploadName = '';
      this.processingUpload = false;
    },

    startUpload(record) {
      this.activeUploadName = record.name || 'receipt';
      this.uploadProgress = 0;
      this.processingUpload = false;
      this.status = `Uploading ${this.activeUploadName}... 0%`;
    },

    uploadRecord(record) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/receipts/upload');
        xhr.responseType = 'json';
        xhr.timeout = 30000;
        const csrfToken = this.csrfToken();
        if (csrfToken) xhr.setRequestHeader('X-CSRFToken', csrfToken);

        xhr.upload.onprogress = (event) => {
          if (!event.lengthComputable) {
            this.status = `Uploading ${this.activeUploadName}...`;
            return;
          }
          this.uploadProgress = Math.round((event.loaded / event.total) * 100);
          this.status = `Uploading ${this.activeUploadName}... ${this.uploadProgress}%`;
        };

        xhr.upload.onload = () => {
          this.uploadProgress = 100;
          this.processingUpload = true;
          this.status = `Upload complete. Reading receipt details for ${this.activeUploadName} on the server...`;
        };

        xhr.onload = () => {
          this.processingUpload = false;
          resolve({ status: xhr.status, body: xhr.response });
        };

        xhr.onerror = () => {
          this.processingUpload = false;
          reject(new Error('Upload failed'));
        };

        xhr.ontimeout = () => {
          this.processingUpload = false;
          reject(new Error('Upload timed out'));
        };

        xhr.onabort = () => {
          this.processingUpload = false;
          reject(new Error('Upload aborted'));
        };

        const form = new FormData();
        form.append('image', record.file, record.name);
        xhr.send(form);
      });
    },

    async syncQueue() {
      if (!this.online || this.syncing || !this.db) return;
      const records = await this.records();
      if (!records.length) {
        this.queuedCount = 0;
        this.resetUploadState();
        this.status = 'No local receipts waiting to sync.';
        return;
      }
      this.syncing = true;
      try {
        for (const record of records) {
          this.startUpload(record);
          const response = await this.uploadRecord(record);
          if (response.status === 201 || response.status === 409) {
            await this.removeRecord(record.hash);
          } else if (response.status === 401 || response.status === 403) {
            this.resetUploadState();
            this.status = 'Sign in again to resume syncing queued receipts.';
            break;
          } else {
            this.resetUploadState();
            this.status = `Sync paused: server returned ${response.status}.`;
            break;
          }
        }
      } catch (error) {
        this.resetUploadState();
        this.status = navigator.onLine
          ? 'Server unreachable. Receipt saved locally.'
          : 'Offline. New captures will stay on this device.';
      } finally {
        this.syncing = false;
        await this.refreshQueue();
        if (!this.queuedCount) {
          this.resetUploadState();
          this.status = 'All local receipts are synced.';
        }
      }
    },
  }));
});
