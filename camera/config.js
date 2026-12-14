window.CameraConfig = {
  // Ordered filter presets matching the original prototype
  filters: [
    { name: 'NATURAL', color: '#dddddd', saturate: 1,    contrast: 1,    brightness: 1,    sepia: 0   },
    { name: 'ONYX',    color: '#777777', saturate: 0,    contrast: 1.25, brightness: 0.95, sepia: 0   },
    { name: 'SILVER',  color: '#bbbbbb', saturate: 0,    contrast: 0.95, brightness: 1.1,  sepia: 0   },
    { name: 'WARM',    color: '#c8793f', saturate: 1.15, contrast: 1,    brightness: 1.02, sepia: 0.3 },
    { name: 'VIVID',   color: '#d0453a', saturate: 1.5,  contrast: 1.1,  brightness: 1,    sepia: 0   },
    { name: 'FADE',    color: '#8a9a8c', saturate: 0.7,  contrast: 0.85, brightness: 1.1,  sepia: 0.1 }
  ],

  zoomPresets: [0.5, 1, 2, 5],
  maxPinchZoom: 8,
  zoomDurationMs: 300,

  image: {
    originalQuality: 0.92,
    displayMaxEdge: 2048,
    displayQuality: 0.85,
    thumbMaxEdge: 400,
    thumbQuality: 0.78
  },

  // Apps Script POST ceiling is 50 MB; Base64 adds ~33% overhead.
  // Photos above this raw size stay on the phone (Download still works).
  maxUploadRawMB: 32,

  // Location fix: quick low-power try first, then a precise try, then the last cached fix.
  gps: {
    quickTimeoutMs: 10000,
    quickMaxAgeMs: 5 * 60 * 1000,
    preciseTimeoutMs: 20000,
    cacheMaxAgeMs: 3 * 60 * 60 * 1000
  },

  // Upload queue: delays between automatic retries (the last value repeats).
  upload: {
    retryDelaysMs: [5000, 15000, 45000, 120000, 300000, 600000],
    requestTimeoutMs: 300000
  },

  gallery: {
    pageSize: 20
  },

  // PUBLIC values only. Never put a GitHub token or any secret in this file.
  // 1) OAuth client ID from Google Cloud Console (Web application type)
  googleClientId: 'https://675230011997-i7lkihs6hof5vqm7fgcjh49mkvk36cgk.apps.googleusercontent.com',
  // 2) Web app URL from Apps Script > Deploy (ends with /exec)
  appsScriptUrl: 'https://script.google.com/macros/s/AKfycbw-FwsHtVAV9_IAZNlS8zUKkJ21apLJ-5Nhv-98u6v1DvBNFWB4xmaEVL1xz-Q4I_n1/exec'
};
