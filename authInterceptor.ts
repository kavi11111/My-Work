import axios from "axios";
import { RootState, store } from "../store/store";
import { fetchUser } from "../store/slices/authSlice";

let isRefreshing = false;
let refreshSubscribers: ((token: string) => void)[] = [];
const MAX_RETRIES = 1;

const api = axios.create({
  baseURL: "",
});

const isTokenExpired = (token: string): boolean => {
  try {
    const tokenData = JSON.parse(atob(token.split('.')[1]));
    return tokenData.exp * 1000 < Date.now();
  } catch {
    return true;
  }
};

const onRefreshed = (token: string) => {
  refreshSubscribers.map(cb => cb(token));
  refreshSubscribers = [];
};

// Request Interceptor
api.interceptors.request.use(
  (config) => {
    const state: RootState = store.getState(); 
    const token = state.auth.accessToken; 

    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }

    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Response Interceptor
api.interceptors.response.use(
  (response) => {
    return response;
  },
  async (error) => {
    if (axios.isCancel(error)) {
      return Promise.reject(error);
    }

    const originalRequest = error.config;

    if (error.response?.status === 403) {
      const state: RootState = store.getState();
      const currentToken = state.auth.accessToken;

      if (currentToken && 
        isTokenExpired(currentToken) && 
        (!originalRequest._retryCount || originalRequest._retryCount < MAX_RETRIES)) {
        
        originalRequest._retryCount = (originalRequest._retryCount || 0) + 1;

        if (!isRefreshing) {
          isRefreshing = true;
          
          try {
            await store.dispatch(fetchUser());
            const newToken = store.getState().auth.accessToken;
            console.log(newToken)
            isRefreshing = false;
            onRefreshed(newToken);
            return api(originalRequest);
          } catch (refreshError) {
            isRefreshing = false;
            return Promise.reject(refreshError);
          }
        }

        return new Promise(resolve => {
          refreshSubscribers.push((token: string) => {
            originalRequest.headers.Authorization = `Bearer ${token}`;
            resolve(api(originalRequest));
          });
        });
      }
    }

    return Promise.reject(error);
  }
);

export default api;
