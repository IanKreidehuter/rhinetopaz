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
  // Warn if raw photo bundle or video approaches this limit.
  maxUploadRawMB: 32,

  // Populated in Phases 2 and 3 (never store secrets or GitHub tokens here)
  googleClientId: '',
  appsScriptUrl: ''
};
