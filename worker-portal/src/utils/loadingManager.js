/**
 * Centralized reference-counted loading state manager.
 * Tracks concurrent in-flight API requests and async operations without getting stuck.
 */

let activeCount = 0;
const listeners = new Set();

function notify() {
  for (const listener of listeners) {
    try {
      listener(activeCount);
    } catch {
      // Never let a listener error break loading state tracking
    }
  }
}

export function getLoadingCount() {
  return activeCount;
}

export function subscribeLoading(listener) {
  listeners.add(listener);
  listener(activeCount);
  return () => {
    listeners.delete(listener);
  };
}

export function startLoading() {
  activeCount += 1;
  notify();
}

export function stopLoading() {
  activeCount = Math.max(0, activeCount - 1);
  notify();
}

export function resetLoading() {
  if (activeCount !== 0) {
    activeCount = 0;
    notify();
  }
}

/**
 * Wrap any non-axios async operation with global loading tracking.
 */
export async function withGlobalLoading(asyncFn) {
  startLoading();
  try {
    return await asyncFn();
  } finally {
    stopLoading();
  }
}

/**
 * Register request/response interceptors on an Axios instance so every genuine
 * API operation shows the global loading indicator and always clears on success/error.
 * Pass `{ skipGlobalLoader: true }` in Axios request config for silent background polls.
 */
export function registerAxiosLoading(axiosInstance) {
  if (!axiosInstance || axiosInstance.__globalLoaderRegistered) return;
  axiosInstance.__globalLoaderRegistered = true;

  axiosInstance.interceptors.request.use(
    (config) => {
      if (config && !config.skipGlobalLoader) {
        config.__trackedByGlobalLoader = true;
        startLoading();
      }
      return config;
    },
    (error) => {
      if (error?.config?.__trackedByGlobalLoader) {
        error.config.__trackedByGlobalLoader = false;
        stopLoading();
      }
      return Promise.reject(error);
    }
  );

  axiosInstance.interceptors.response.use(
    (response) => {
      if (response?.config?.__trackedByGlobalLoader) {
        response.config.__trackedByGlobalLoader = false;
        stopLoading();
      }
      return response;
    },
    (error) => {
      if (error?.config?.__trackedByGlobalLoader) {
        error.config.__trackedByGlobalLoader = false;
        stopLoading();
      }
      return Promise.reject(error);
    }
  );
}
