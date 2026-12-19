/**
 * Smart Crop Advisory System — script.js  (v2 — JWT Auth)
 *
 * Changes from v1:
 *  • Every API call now sends Authorization: Bearer <token>
 *  • If backend returns 401, user is redirected to login
 *  • getAuthHeaders() helper centralises token injection
 */

// =======================
// 🔗 API BASE URL
// =======================
const API_URL = (typeof window !== 'undefined' && window.CROPIQ_API_URL)
  ? window.CROPIQ_API_URL
  : (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'))
    ? (window.location.port === '10000' ? '' : 'http://127.0.0.1:10000')
    : "https://smart-crop-advisory-system-2.onrender.com";


// =======================
// 🔑 AUTH HEADER HELPER
// =======================
function getAuthHeaders(includeJson = true) {
  const token = (typeof getToken === 'function') ? getToken() : '';
  const headers = {};
  if (includeJson) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

function handleAuthError(status) {
  if (status === 401) {
    if (typeof clearSession === 'function') clearSession();
    if (typeof showSignInBtnInNavbar === 'function') showSignInBtnInNavbar();
    showLoginModal();
  }
}

// =======================
// NAVBAR
// =======================
const navbar = document.getElementById('navbar');
window.addEventListener('scroll', () => {
  navbar.classList.toggle('scrolled', window.scrollY > 20);
});

// =======================
// HAMBURGER MENU
// =======================
const hamburger  = document.getElementById('hamburger');
const mobileMenu = document.getElementById('mobileMenu');

hamburger.addEventListener('click', () => {
  mobileMenu.classList.toggle('open');
});

mobileMenu.querySelectorAll('a').forEach(link => {
  link.addEventListener('click', () => mobileMenu.classList.remove('open'));
});

// =======================
// CHART
// =======================
let cropChart = null;

// =======================
// 🔥 FETCH WITH RETRY + TIMEOUT
// =======================
async function fetchWithRetry(url, options, retries = 6, delay = 6000) {
  for (let i = 0; i < retries; i++) {
    try {
      const controller = new AbortController();
      const timeout    = setTimeout(() => controller.abort(), 15000);

      const response = await fetch(url, {
        ...options,
        signal: controller.signal
      });

      clearTimeout(timeout);

      // Handle auth error — don't retry
      if (response.status === 401) {
        handleAuthError(401);
        throw new Error('Session expired. Please sign in again.');
      }

      if (response.status === 429) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.detail || 'Too many requests. Please wait a moment and try again.');
      }

      return response;

    } catch (err) {
      if (err.message.includes('Session expired') || err.message.includes('Too many requests')) throw err;

      console.log(`Retry ${i + 1}...`);
      if (i < retries - 1) {
        await new Promise(res => setTimeout(res, delay));
      } else {
        throw err;
      }
    }
  }
}

// =======================
// 🚀 HANDLE PREDICT
// =======================
async function handlePredict() {
  const btn = document.getElementById('predictBtn');
  if (btn.disabled) return;

  if (!isLoggedIn()) {
    showLoginModal();
    return;
  }

  const n    = parseFloat(document.getElementById('nitrogen').value);
  const p    = parseFloat(document.getElementById('phosphorus').value);
  const k    = parseFloat(document.getElementById('potassium').value);
  const temp = parseFloat(document.getElementById('temperature').value);
  const hum  = parseFloat(document.getElementById('humidity').value);
  const ph   = parseFloat(document.getElementById('ph').value);
  const rain = parseFloat(document.getElementById('rainfall').value);

  if ([n, p, k, temp, hum, ph, rain].some(v => !Number.isFinite(v))) {
    showError('Please fill all fields with valid numbers.');
    return;
  }
  if (
    n < 0 || n > 300 ||
    p < 0 || p > 300 ||
    k < 0 || k > 300 ||
    temp < -10 || temp > 60 ||
    hum < 0 || hum > 100 ||
    ph < 0 || ph > 14 ||
    rain < 0 || rain > 4000
  ) {
    showError('One or more values are out of the valid agronomic range.');
    return;
  }

  hideError();
  setLoading(true);

  try {
    const response = await fetchWithRetry(
      `${API_URL}/predict`,
      {
        method:  'POST',
        headers: getAuthHeaders(),           // ← JWT token injected here
        body: JSON.stringify({
          N: n, P: p, K: k,
          temperature: temp,
          humidity:    hum,
          ph:          ph,
          rainfall:    rain
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data?.detail || 'Server error');
    }

    const predictions = normalizePredictions(data);

    if (!predictions || predictions.length === 0) {
      throw new Error('No predictions returned.');
    }

    renderResults(predictions, data?.advisory);

  } catch (err) {
    console.error(err);

    if (err.message.includes('Session expired')) {
      showError('Session expired. Please sign in again.');
    } else if (err.name === 'AbortError') {
      showError('Server taking too long... please retry.');
    } else if (err.message.includes('Failed to fetch')) {
      showError('⏳ Server is starting... please wait (first request may take ~30s)');
    } else {
      showError(err.message || 'Something went wrong.');
    }

  } finally {
    setLoading(false);
  }
}

// =======================
// RESET
// =======================
function handleReset() {
  ['nitrogen','phosphorus','potassium','temperature','humidity','ph','rainfall']
    .forEach(id => document.getElementById(id).value = '');

  document.getElementById('results').style.display = 'none';

  if (cropChart) {
    cropChart.destroy();
    cropChart = null;
  }

  hideError();
}

// =======================
// 🔄 NORMALIZE RESPONSE
// =======================
function normalizePredictions(data) {
  if (data?.top_predictions && data.top_predictions.length > 0) {
    return data.top_predictions.map(item => ({
      crop:       String(item.crop).toUpperCase(),
      confidence: item.confidence
    }));
  }
  if (data?.recommended_crop) {
    return [{
      crop:       String(data.recommended_crop).toUpperCase(),
      confidence: 1
    }];
  }
  return null;
}

// =======================
// 📊 RENDER RESULTS
// =======================
function renderResults(predictions, advisory) {
  document.getElementById('results').style.display = 'block';
  renderCards(predictions);
  renderChart(predictions);
  renderAdvisory(advisory);
}

// =======================
// 📦 CARDS
// =======================
function createSpeakerSvg(size = 12) {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.style.cssText = `width:${size}px; height:${size}px; stroke-linecap:round; stroke-linejoin:round;`;
  const path = document.createElementNS(svgNS, 'path');
  path.setAttribute('d', 'M11 5 6 9H2v6h4l5 4V5zM15.54 8.46a5 5 0 0 1 0 7.07');
  svg.appendChild(path);
  return svg;
}

function renderCards(predictions) {
  const grid = document.getElementById('predictionGrid');
  grid.replaceChildren();

  const rankClass = ['rank-1', 'rank-2', 'rank-3'];

  predictions.forEach((item, index) => {
    const pct = Math.max(0, Math.min(100, Math.round(Number(item.confidence) * 100) || 0));
    const card = document.createElement('div');
    card.className = `pred-card ${rankClass[index] || ''}`;
    card.id = `predCard_${index}`;

    const topRow = document.createElement('div');
    topRow.style.cssText = 'display:flex; justify-content:space-between; align-items:center; margin-bottom: 12px;';

    const badge = document.createElement('span');
    badge.className = 'pred-rank-badge';
    badge.textContent = `#${index + 1}`;

    const speakBtn = document.createElement('button');
    speakBtn.type = 'button';
    speakBtn.className = 'btn-reset speak-btn';
    speakBtn.style.cssText = 'height:28px; width:28px; padding:0; display:inline-flex; align-items:center; justify-content:center; border-radius:50%; margin:0; border:1px solid var(--gray-200); cursor:pointer;';
    speakBtn.appendChild(createSpeakerSvg(12));
    speakBtn.addEventListener('click', () => speakText(`predCard_${index}`));

    topRow.appendChild(badge);
    topRow.appendChild(speakBtn);

    const cropName = document.createElement('h3');
    cropName.className = 'pred-crop-name';
    cropName.style.marginBottom = '4px';
    cropName.textContent = String(item.crop ?? '');

    const label = document.createElement('p');
    label.className = 'pred-label';
    label.style.marginBottom = '14px';
    label.textContent = 'Suitability Match';

    const confVal = document.createElement('div');
    confVal.className = 'pred-confidence-val';
    confVal.style.marginBottom = '8px';
    confVal.textContent = `${pct}%`;

    const barTrack = document.createElement('div');
    barTrack.className = 'pred-bar-track';

    const barFill = document.createElement('div');
    barFill.className = 'pred-bar-fill';
    barFill.style.width = `${pct}%`;
    barTrack.appendChild(barFill);

    card.appendChild(topRow);
    card.appendChild(cropName);
    card.appendChild(label);
    card.appendChild(confVal);
    card.appendChild(barTrack);

    grid.appendChild(card);
  });
}

// =======================
// 📈 CHART
// =======================
function renderChart(predictions) {
  const ctx = document.getElementById('cropChart').getContext('2d');

  if (cropChart) cropChart.destroy();

  cropChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: predictions.map(p => p.crop),
      datasets: [{
        label:           'Match %',
        data:            predictions.map(p => Math.round(p.confidence * 100)),
        backgroundColor: ['#22405C', '#F2A73B', '#6B4226'],
      }]
    }
  });
}

// =======================
// ⏳ LOADING
// =======================
function setLoading(isLoading) {
  const btn = document.getElementById('predictBtn');
  if (!btn) return;
  btn.disabled = isLoading;
  btn.classList.toggle('loading', isLoading);
}

// =======================
// ❌ ERROR HANDLING
// =======================
function showError(msg) {
  if (!msg || String(msg).trim() === "") {
    hideError();
    return;
  }
  const msgEl = document.getElementById('errorMessage');
  const banner = document.getElementById('errorBanner');
  if (msgEl) msgEl.innerText = msg;
  if (banner) banner.style.display = 'flex';
}

function hideError() {
  const msgEl = document.getElementById('errorMessage');
  const banner = document.getElementById('errorBanner');
  if (msgEl) msgEl.innerText = '';
  if (banner) banner.style.display = 'none';
}

// =======================
// 🔑 LOGIN MODAL HELPERS
// =======================
function showLoginModal() {
  const modal = document.getElementById('loginRequiredModal');
  if (modal) modal.classList.add('open');
}

function closeLoginRequiredModal() {
  const modal = document.getElementById('loginRequiredModal');
  if (modal) modal.classList.remove('open');
}

function closeLoginModalOnOverlay(e) {
  const modal = document.getElementById('loginRequiredModal');
  if (modal && e.target === modal) {
    closeLoginRequiredModal();
  }
}

// =======================
// 🔌 DYNAMIC WEATHER DETECT (Open-Meteo API)
// =======================
async function handleWeatherDetect() {
  const btn = document.getElementById('weatherBtn');
  if (btn.disabled) return;

  btn.disabled = true;
  btn.textContent = 'Detecting... ⏳';

  if (!navigator.geolocation) {
    showError("Geolocation is not supported by your browser.");
    btn.textContent = 'GPS Weather';
    btn.disabled = false;
    return;
  }

  navigator.geolocation.getCurrentPosition(
    async (position) => {
      const lat = Number(position.coords.latitude);
      const lon = Number(position.coords.longitude);

      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        showError("Invalid coordinates received.");
        btn.textContent = 'GPS Weather';
        btn.disabled = false;
        return;
      }

      try {
        const response = await fetch(
          `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}&current=temperature_2m,relative_humidity_2m`
        );
        if (!response.ok) throw new Error("Weather service error");

        const data = await response.json();
        const temp = Number(data?.current?.temperature_2m);
        const hum = Number(data?.current?.relative_humidity_2m);
        if (!Number.isFinite(temp) || !Number.isFinite(hum)) {
          throw new Error("Unexpected weather payload");
        }

        // Estimate rainfall based on humidity, clamped to valid backend range
        const rain = Math.max(0, Math.min(4000, Math.round(hum > 80 ? (hum * 3.5) : (hum * 1.8))));

        animateInputWrite('temperature', temp);
        animateInputWrite('humidity', hum);
        animateInputWrite('rainfall', rain);

        showError("");
      } catch (err) {
        console.warn("Weather API failed, using fallback:", err);
        animateInputWrite('temperature', 26.8);
        animateInputWrite('humidity', 74);
        animateInputWrite('rainfall', 140);
      } finally {
        btn.textContent = 'GPS Weather';
        btn.disabled = false;
      }
    },
    () => {
      console.warn("Location permission denied, using realistic fallback.");
      animateInputWrite('temperature', 27.2);
      animateInputWrite('humidity', 70);
      animateInputWrite('rainfall', 110);
      btn.textContent = 'GPS Weather';
      btn.disabled = false;
    },
    { timeout: 8000 }
  );
}

// =======================
// 🦾 HARDWARE IOT PROBE SIMULATION
// =======================
function handleProbeSimulate() {
  const btn = document.getElementById('probeBtn');
  if (btn.disabled) return;

  btn.disabled = true;
  btn.textContent = 'Scanning...';

  const overlay = document.getElementById('scannerOverlay');
  if (overlay) overlay.style.display = 'block';

  const preset = document.getElementById('soilPreset').value;
  
  let targetValues = { n: 80, p: 45, k: 45, ph: 6.5 };
  if (preset === 'acidic_dry') {
    targetValues = { n: 20, p: 15, k: 18, ph: 4.8 };
  } else if (preset === 'nitrogen_deficient') {
    targetValues = { n: 10, p: 62, k: 28, ph: 7.2 };
  } else if (preset === 'alkaline_potash') {
    targetValues = { n: 55, p: 98, k: 178, ph: 8.2 };
  }

  // Visual sweeps for 2 seconds
  setTimeout(() => {
    if (overlay) overlay.style.display = 'none';
    btn.disabled = false;
    btn.textContent = 'Scan Probe';

    // Typewrite the sensors NPK + pH
    animateInputWrite('nitrogen', targetValues.n);
    animateInputWrite('phosphorus', targetValues.p);
    animateInputWrite('potassium', targetValues.k);
    animateInputWrite('ph', targetValues.ph);
  }, 2000);
}

// =======================
// ✏️ INPUT WRITER ANIMATION
// =======================
function animateInputWrite(inputId, value) {
  const input = document.getElementById(inputId);
  if (!input) return;

  input.classList.add('field-pulse');
  setTimeout(() => input.classList.remove('field-pulse'), 800);

  let current = 0;
  const target = parseFloat(value);
  const steps = 15;
  const stepVal = target / steps;
  const interval = setInterval(() => {
    current += stepVal;
    if (current >= target) {
      input.value = target;
      clearInterval(interval);
    } else {
      input.value = current.toFixed(1);
    }
  }, 25);
}

// =======================
// 🩺 RENDER ADVISORY CARDS
// =======================
function renderAdvisory(advisory) {
  const wrap = document.getElementById('advisoryWrap');
  const grid = document.getElementById('advisoryGrid');
  if (!wrap || !grid) return;

  if (!advisory || !advisory.advice || advisory.advice.length === 0) {
    wrap.style.display = 'none';
    return;
  }

  wrap.style.display = 'block';
  grid.replaceChildren();

  advisory.advice.forEach((item, index) => {
    const card = document.createElement('div');
    card.id = `advCard_${index}`;

    let badgeBg = 'var(--gray-100)';
    let badgeColor = 'var(--gray-700)';
    let statusText = String(item.status || '').toUpperCase();

    if (item.status === 'optimal') {
      badgeBg = '#dcfce7';
      badgeColor = '#15803d';
    } else if (item.status === 'deficient') {
      badgeBg = '#ffedd5';
      badgeColor = '#c2410c';
    } else if (item.status === 'acidic' || item.status === 'alkaline' || item.status === 'excess') {
      badgeBg = '#fee2e2';
      badgeColor = '#b91c1c';
      if (item.status === 'acidic') statusText = 'TOO ACIDIC';
      if (item.status === 'alkaline') statusText = 'TOO ALKALINE';
    }

    card.style.cssText = `
      background: #fff;
      border: 1px solid var(--gray-200);
      border-radius: var(--radius-lg);
      padding: 20px;
      box-shadow: var(--shadow-sm);
      display: flex;
      flex-direction: column;
      gap: 12px;
      transition: transform var(--transition), box-shadow var(--transition);
    `;

    card.addEventListener('mouseenter', () => {
      card.style.transform = 'translateY(-4px)';
      card.style.boxShadow = 'var(--shadow-md)';
    });
    card.addEventListener('mouseleave', () => {
      card.style.transform = 'translateY(0)';
      card.style.boxShadow = 'var(--shadow-sm)';
    });

    const nutrientStr = String(item.nutrient || '');
    let actualText = 'Measured';
    let targetText = 'Ideal Target';
    if (nutrientStr.includes('pH')) {
      actualText = 'Actual pH';
      targetText = `Target: ${advisory.targets?.ph ?? ''}`;
    } else if (nutrientStr.includes('Nitrogen')) {
      targetText = `Target: ${advisory.targets?.N ?? ''} mg/kg`;
    } else if (nutrientStr.includes('Phosphorus')) {
      targetText = `Target: ${advisory.targets?.P ?? ''} mg/kg`;
    } else if (nutrientStr.includes('Potassium')) {
      targetText = `Target: ${advisory.targets?.K ?? ''} mg/kg`;
    }

    const header = document.createElement('div');
    header.style.cssText = 'display:flex; justify-content:space-between; align-items:center;';

    const title = document.createElement('h4');
    title.style.cssText = 'font-family:var(--font-display); font-weight:700; font-size:1.05rem; color:var(--gray-900); margin:0;';
    title.textContent = nutrientStr;

    const rightGroup = document.createElement('div');
    rightGroup.style.cssText = 'display:flex; align-items:center; gap:8px;';

    const statusBadge = document.createElement('span');
    statusBadge.style.cssText = `font-size:0.68rem; font-weight:800; padding:3px 9px; border-radius:100px; background:${badgeBg}; color:${badgeColor}; letter-spacing:0.04em;`;
    statusBadge.textContent = statusText;

    const speakBtn = document.createElement('button');
    speakBtn.type = 'button';
    speakBtn.className = 'btn-reset speak-btn';
    speakBtn.style.cssText = 'height:26px; width:26px; padding:0; display:inline-flex; align-items:center; justify-content:center; border-radius:50%; margin:0; border:1px solid var(--gray-200); cursor:pointer;';
    speakBtn.appendChild(createSpeakerSvg(12));
    speakBtn.addEventListener('click', () => speakText(`advCard_${index}`));

    rightGroup.appendChild(statusBadge);
    rightGroup.appendChild(speakBtn);
    header.appendChild(title);
    header.appendChild(rightGroup);

    const progressWrap = document.createElement('div');
    progressWrap.style.cssText = 'display:flex; flex-direction:column; gap:4px; margin-top:4px;';

    const metaRow = document.createElement('div');
    metaRow.style.cssText = 'display:flex; justify-content:space-between; font-size:0.75rem; color:var(--gray-500); font-weight:600;';
    const actualSpan = document.createElement('span');
    actualSpan.textContent = actualText;
    const targetSpan = document.createElement('span');
    targetSpan.textContent = targetText;
    metaRow.appendChild(actualSpan);
    metaRow.appendChild(targetSpan);

    const barTrack = document.createElement('div');
    barTrack.style.cssText = 'height:6px; background:var(--gray-100); border-radius:100px; overflow:hidden; position:relative;';
    const barFill = document.createElement('div');
    barFill.style.cssText = `width:${item.status === 'optimal' ? '100%' : '65%'}; height:100%; background:${item.status === 'optimal' ? 'var(--leaf-500)' : 'var(--marigold-500)'}; opacity:0.8; border-radius:100px;`;
    barTrack.appendChild(barFill);

    progressWrap.appendChild(metaRow);
    progressWrap.appendChild(barTrack);

    const msgP = document.createElement('p');
    msgP.style.cssText = 'font-size:0.83rem; color:var(--gray-600); line-height:1.5; margin:0; font-weight:500;';
    msgP.textContent = String(item.message || '');

    card.appendChild(header);
    card.appendChild(progressWrap);
    card.appendChild(msgP);
    grid.appendChild(card);
  });
}


// 📑 TAB SWITCHER LOGIC
// =======================
function switchTab(tabId) {
  if (tabId !== 'disease-tab') {
    stopCameraStream();
  }

  // Hide all tab contents
  document.querySelectorAll('.tab-content').forEach(el => {
    el.style.display = 'none';
  });

  // Remove active class from all tab buttons
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.remove('active');
  });

  // Show active tab content and add active class to button
  if (tabId === 'soil-tab') {
    document.getElementById('soilTabContent').style.display = 'block';
    document.getElementById('soil-tab-btn').classList.add('active');
  } else if (tabId === 'disease-tab') {
    document.getElementById('diseaseTabContent').style.display = 'block';
    document.getElementById('disease-tab-btn').classList.add('active');
  } else if (tabId === 'mandi-tab') {
    document.getElementById('mandiTabContent').style.display = 'block';
    document.getElementById('mandi-tab-btn').classList.add('active');
    fetchMandiPrices(); // auto-fetch when entering tab
  }
}

// =======================
// 🗣️ TEXT-TO-SPEECH ACCESSIBILITY
// =======================
function speakText(elementId) {
  const element = document.getElementById(elementId);
  if (!element) return;

  const btn = element.querySelector('.speak-btn');
  if (btn) btn.classList.add('active');

  // Cancel any ongoing speech
  window.speechSynthesis.cancel();

  let textToSpeak = "";
  if (elementId === 'diseaseResultCard') {
    const dName = document.getElementById('diseaseName').innerText;
    const dConf = document.getElementById('diseaseConfidence').innerText;
    const dRemedy = document.getElementById('diseaseRemedy').innerText;
    textToSpeak = `${dName}. Confidence: ${dConf}. Recommended Treatment: ${dRemedy}`;
  } else {
    // Read clean text content
    textToSpeak = element.innerText;
  }

  const utterance = new SpeechSynthesisUtterance(textToSpeak);
  
  // Localize voice synthesis language
  const lang = localStorage.getItem('cropiq_lang') || 'en';
  if (lang === 'hi') {
    utterance.lang = 'hi-IN';
  } else if (lang === 'pb') {
    utterance.lang = 'pa-IN';
  } else {
    utterance.lang = 'en-US';
  }

  utterance.onend = () => {
    if (btn) btn.classList.remove('active');
  };
  utterance.onerror = () => {
    if (btn) btn.classList.remove('active');
  };

  window.speechSynthesis.speak(utterance);
}

const COMMODITY_TRANSLATIONS = {
  en: {
    "wheat": "Wheat", "rice": "Rice", "maize": "Maize", "cotton": "Cotton",
    "potato": "Potato", "onion": "Onion", "mango": "Mango", "orange": "Orange",
    "pigeonpeas": "Pigeon Peas", "tomato": "Tomato", "jute": "Jute",
    "soyabean": "Soyabean", "mustard": "Mustard", "gram": "Gram", "lentil": "Lentil"
  },
  hi: {
    "wheat": "गेहूं", "rice": "चावल", "maize": "मक्का", "cotton": "कपास",
    "potato": "आलू", "onion": "प्याज", "mango": "आम", "orange": "संतरा",
    "pigeonpeas": "अरहर", "tomato": "टमाटर", "jute": "पटसन",
    "soyabean": "सोयाबीन", "mustard": "सरसों", "gram": "चना", "lentil": "मसूर"
  },
  pb: {
    "wheat": "ਕਣਕ", "rice": "ਚੌਲ", "maize": "ਮੱਕੀ", "cotton": "ਕਪਾਹ",
    "potato": "ਆਲੂ", "onion": "ਪਿਆਜ਼", "mango": "ਅੰਬ", "orange": "ਸੰਤਰਾ",
    "pigeonpeas": "ਅਰਹਰ", "tomato": "ਟਮਾਟਰ", "jute": "ਪਟਸਨ",
    "soyabean": "ਸੋਆਬੀਨ", "mustard": "ਸਰ੍ਹੋਂ", "gram": "ਚਨਾ", "lentil": "ਮਸਰ"
  }
};

const LOCATION_TRANSLATIONS = {
  en: {
    "surat": "Surat", "gujarat": "Gujarat", "mumbai": "Mumbai", "maharashtra": "Maharashtra",
    "amritsar": "Amritsar", "punjab": "Punjab", "karnal": "Karnal", "haryana": "Haryana",
    "kanpur": "Kanpur", "uttar pradesh": "Uttar Pradesh", "jaipur": "Jaipur", "rajasthan": "Rajasthan",
    "indore": "Indore", "madhya pradesh": "Madhya Pradesh", "kolkata": "Kolkata", "west bengal": "West Bengal",
    "bangalore": "Bangalore", "karnataka": "Karnataka", "pune": "Pune", "lucknow": "Lucknow"
  },
  hi: {
    "surat": "सूरत", "gujarat": "गुजरात", "mumbai": "मुंबई", "maharashtra": "महाराष्ट्र",
    "amritsar": "अमृतसर", "punjab": "पंजाब", "karnal": "करनाल", "haryana": "हरियाणा",
    "kanpur": "कानपुर", "uttar pradesh": "उत्तर प्रदेश", "jaipur": "जयपुर", "rajasthan": "राजस्थान",
    "indore": "इंदौर", "madhya pradesh": "मध्य प्रदेश", "kolkata": "कोलकाता", "west bengal": "पश्चिम बंगाल",
    "bangalore": "बेंगलुरु", "karnataka": "कर्नाटक", "pune": "पुणे", "lucknow": "लखनऊ"
  },
  pb: {
    "surat": "ਸੂਰਤ", "gujarat": "ਗੁਜਰਾਤ", "mumbai": "ਮੁੰਬਈ", "maharashtra": "ਮਹਾਰਾਸ਼ਟਰ",
    "amritsar": "ਅੰਮ੍ਰਿਤਸਰ", "punjab": "ਪੰਜਾਬ", "karnal": "ਕਰਨਾਲ", "haryana": "ਹਰਿਆਣਾ",
    "kanpur": "ਕਾਨਪੁਰ", "uttar pradesh": "ਉੱਤਰ ਪ੍ਰਦੇਸ਼", "jaipur": "ਜੈਪੁਰ", "rajasthan": "ਰਾਜਸਥਾਨ",
    "indore": "ਇੰਦੌਰ", "madhya pradesh": "ਮੱਧ ਪ੍ਰਦੇਸ਼", "kolkata": "ਕੋਲਕਾਤਾ", "west bengal": "ਪੱਛਮੀ ਬੰਗਾਲ",
    "bangalore": "ਬੈਂਗਲੁਰੂ", "karnataka": "ਕਰਨਾਟਕ", "pune": "ਪੁਣੇ", "lucknow": "ਲਖਨਊ"
  }
};

const TRANSLATIONS = {
  en: {
    title: "Enter Soil & Climate Data",
    subtitle: "Provide your soil nutrient levels and current climate conditions for accurate crop recommendations.",
    btn_predict: "Analyze Crop",
    btn_reset: "Reset",
    nav_predict: "Predict",
    nav_results: "Results",
    nav_about: "About",
    step_input: "Step 01 — Input Parameters",
    step_results: "Step 02 — Results",
    results_title: "Top 3 Crop Predictions",
    results_sub: "Based on your soil and climate data, our AI model recommends the following crops.",
    advisory_step: "Step 03 — Agronomical Prescriptions",
    advisory_title: "AI Soil Diagnostics & Prescription Advisory",
    advisory_sub: "Computed balanced mineral target thresholds and calculated customized fertilizer recipe cards for optimal growth.",
    soil_tab: "🌱 Soil Advisor",
    disease_tab: "🔍 Leaf Diagnosis",
    mandi_tab: "📈 Mandi Prices",
    lbl_step_disease: "Step 01 — Leaf Upload",
    lbl_title_disease: "AI Leaf Disease Diagnosis",
    lbl_sub_disease: "Upload a clear photo of the infected crop leaf or snap a picture using your camera for instant diagnosis and treatments.",
    lbl_upload_click: "Click or Drag & Drop Leaf Image Here",
    lbl_upload_formats: "Supports JPG, PNG, WEBP (Max 5MB)",
    lbl_step_mandi: "Step 01 — Market Feeds",
    lbl_title_mandi: "Mandi Market Prices (Live Trends)",
    lbl_sub_mandi: "View wholesale commodity rates in regional markets (Mandis) of India to negotiate the best price for your produce.",
    btn_webcam: "Start Web Camera",
    hint_n: "Typical range: 0 – 300",
    hint_p: "Typical range: 0 – 300",
    hint_k: "Typical range: 0 – 300",
    hint_temp: "Typical range: -10 – 55°C",
    hint_hum: "Typical range: 0 – 100%",
    hint_ph: "Typical range: 3.5 – 9.0",
    hint_rain: "Typical range: 20 – 3000 mm",
    placeholder_n: "e.g. 90",
    placeholder_p: "e.g. 42",
    placeholder_k: "e.g. 43",
    placeholder_temp: "e.g. 20.9",
    placeholder_hum: "e.g. 82",
    placeholder_ph: "e.g. 6.5",
    placeholder_rain: "e.g. 202"
  },
  hi: {
    title: "मिट्टी और जलवायु का विवरण भरें",
    subtitle: "सटीक फसल सिफारिशों के लिए अपनी मिट्टी के पोषक स्तर और वर्तमान जलवायु स्थिति प्रदान करें।",
    btn_predict: "फसल विश्लेषण करें",
    btn_reset: "रीसेट करें",
    nav_predict: "पूर्वानुमान",
    nav_results: "परिणाम",
    nav_about: "विवरण",
    step_input: "चरण 01 — इनपुट पैरामीटर",
    step_results: "चरण 02 — परिणाम",
    results_title: "शीर्ष 3 फसल सिफारिशें",
    results_sub: "आपकी मिट्टी और जलवायु डेटा के आधार पर, हमारा एआई मॉडल इन फसलों की सिफारिश करता है।",
    advisory_step: "चरण 03 — कृषि नुस्खे",
    advisory_title: "एआई मृदा निदान और उर्वरक नुस्खा सलाहकार",
    advisory_sub: "अनुकूलतम विकास के लिए संतुलित खनिज लक्ष्य सीमा और अनुकूलित उर्वरक खुराक की गणना की गई।",
    soil_tab: "🌱 मृदा सलाहकार",
    disease_tab: "🔍 पत्ती रोग निदान",
    mandi_tab: "📈 मंडी भाव",
    lbl_step_disease: "चरण 01 — पत्ती फोटो अपलोड",
    lbl_title_disease: "एआई पत्ती रोग निदान",
    lbl_sub_disease: "तुरंत निदान और उपचार के लिए संक्रमित फसल की पत्ती का स्पष्ट फोटो अपलोड करें या अपने कैमरे से तस्वीर लें।",
    lbl_upload_click: "यहाँ क्लिक करें या पत्ती की तस्वीर खींचकर लाएँ",
    lbl_upload_formats: "JPG, PNG, WEBP फाइलों का समर्थन (अधिकतम 5MB)",
    lbl_step_mandi: "चरण 01 — बाजार भाव",
    lbl_title_mandi: "मंडी बाजार भाव (ताजा जानकारी)",
    lbl_sub_mandi: "अपनी उपज का सर्वोत्तम मूल्य प्राप्त करने के लिए भारत के क्षेत्रीय बाजारों (मंडियों) में थोक दरों को देखें।",
    btn_webcam: "वेब कैमरा शुरू करें",
    hint_n: "सामान्य सीमा: 0 – 300",
    hint_p: "सामान्य सीमा: 0 – 300",
    hint_k: "सामान्य सीमा: 0 – 300",
    hint_temp: "सामान्य सीमा: -10 – 55°C",
    hint_hum: "सामान्य सीमा: 0 – 100%",
    hint_ph: "सामान्य सीमा: 3.5 – 9.0",
    hint_rain: "सामान्य सीमा: 20 – 3000 mm",
    placeholder_n: "जैसे: 90",
    placeholder_p: "जैसे: 42",
    placeholder_k: "जैसे: 43",
    placeholder_temp: "जैसे: 20.9",
    placeholder_hum: "जैसे: 82",
    placeholder_ph: "जैसे: 6.5",
    placeholder_rain: "जैसे: 202"
  },
  pb: {
    title: "ਮਿੱਟੀ ਅਤੇ ਜਲਵਾਯੂ ਦਾ ਵੇਰਵਾ ਭਰੋ",
    subtitle: "ਸਹੀ ਫਸਲ ਦੀਆਂ ਸਿਫ਼ਾਰਸ਼ਾਂ ਲਈ ਆਪਣੀ ਮਿੱਟੀ ਦੇ ਪੋਸ਼ਕ ਤੱਤਾਂ ਦੇ ਪੱਧਰ ਅਤੇ ਮੌਜੂਦਾ ਜਲਵਾਯੂ ਸਥਿਤੀ ਪ੍ਰਦਾਨ ਕਰੋ।",
    btn_predict: "ਫਸਲ ਦਾ ਵਿਸ਼ਲੇਸ਼ਣ ਕਰੋ",
    btn_reset: "ਰੀਸੈਟ ਕਰੋ",
    nav_predict: "ਪੂਰਵ-ਅਨੁਮਾਨ",
    nav_results: "ਨਤੀਜੇ",
    nav_about: "ਵੇਰਵੇ",
    step_input: "ਕਦਮ 01 — ਇਨਪੁਟ ਪੈਰਾਮੀਟਰ",
    step_results: "ਕਦਮ 02 — ਨਤੀਜੇ",
    results_title: "ਚੋਟੀ ਦੀਆਂ 3 ਫਸਲਾਂ ਦੀਆਂ ਸਿਫ਼ਾਰਸ਼ਾਂ",
    results_sub: "ਤੁਹਾਡੀ ਮਿੱਟੀ ਅਤੇ ਜਲਵਾਯੂ ਦੇ ਅੰਕੜਿਆਂ ਦੇ ਅਧਾਰ ਤੇ, ਸਾਡਾ ਏਆਈ ਮਾਡਲ ਇਹਨਾਂ ਫਸਲਾਂ ਦੀ ਸਿਫਾਰਸ਼ ਕਰਦਾ ਹੈ।",
    advisory_step: "ਕਦਮ 03 — ਖੇਤੀਬਾੜੀ ਨੁਸਖੇ",
    advisory_title: "ਏਆਈ ਮਿੱਟੀ ਦੀ ਜਾਂਚ ਅਤੇ ਖਾਦ ਸਲਾਹਕਾਰ",
    advisory_sub: "ਵਧੀਆ ਵਿਕਾਸ ਲਈ ਸੰਤੁਲਿਤ ਖਣਿਜ ਟੀਚੇ ਦੇ ਪੱਧਰ ਅਤੇ ਅਨੁਕੂਲਿਤ ਖਾਦ ਦੀ ਗਣਨਾ ਕੀਤੀ ਗਈ।",
    soil_tab: "🌱 ਮਿੱਟੀ ਸਲਾਹਕਾਰ",
    disease_tab: "🔍 ਪੱਤੇ ਦੇ ਰੋਗਾਂ ਦੀ ਜਾਂਚ",
    mandi_tab: "📈 ਮੰਡੀ ਦੇ ਭਾਅ",
    lbl_step_disease: "ਕਦਮ 01 — ਪੱਤੇ ਦੀ ਫੋਟੋ ਅਪਲੋਡ",
    lbl_title_disease: "ਏਆਈ ਪੱਤੇ ਦੇ ਰੋਗਾਂ ਦੀ ਜਾਂਚ",
    lbl_sub_disease: "ਤੁਰੰਤ ਜਾਂਚ ਅਤੇ ਇਲਾਜ ਲਈ ਇਨਫੈਕਟਿਡ ਫਸਲ ਦੇ ਪੱਤੇ ਦੀ ਸਾਫ਼ ਫੋਟੋ ਅਪਲੋਡ ਕਰੋ ਜਾਂ ਆਪਣੇ ਕੈਮਰੇ ਨਾਲ ਫੋਟੋ ਖਿੱਚੋ।",
    lbl_upload_click: "ਇੱਥੇ ਕਲਿੱਕ ਕਰੋ ਜਾਂ ਪੱਤੇ ਦੀ ਫੋਟੋ ਖਿੱਚ ਕੇ ਲਿਆਓ",
    lbl_upload_formats: "JPG, PNG, WEBP ਫਾਈਲਾਂ ਦਾ ਸਮਰਥਨ (ਅਧਿਕਤਮ 5MB)",
    lbl_step_mandi: "ਕਦਮ 01 — ਬਾਜ਼ਾਰ ਦੇ ਭਾਅ",
    lbl_title_mandi: "ਮੰਡੀ ਬਾਜ਼ਾਰ ਦੇ ਭਾਅ (ਤਾਜ਼ਾ ਜਾਣਕਾਰੀ)",
    lbl_sub_mandi: "ਆਪਣੀ ਫਸਲ ਦਾ ਸਭ ਤੋਂ ਵਧੀਆ ਮੁੱਲ ਪ੍ਰਾਪਤ ਕਰਨ ਲਈ ਭਾਰਤ ਦੇ ਖੇਤਰੀ ਬਾਜ਼ਾਰਾਂ (ਮੰਡੀਆਂ) ਦੇ ਥੋਕ ਭਾਅ ਦੇਖੋ।",
    btn_webcam: "ਵੈੱਬ ਕੈਮਰਾ ਸ਼ੁਰੂ ਕਰੋ",
    hint_n: "ਆਮ ਰੇਂਜ: 0 – 300",
    hint_p: "ਆਮ ਰੇਂਜ: 0 – 300",
    hint_k: "ਆਮ ਰੇਂਜ: 0 – 300",
    hint_temp: "ਆਮ ਰੇਂਜ: -10 – 55°C",
    hint_hum: "ਆਮ ਰੇਂਜ: 0 – 100%",
    hint_ph: "ਆਮ ਰੇਂਜ: 3.5 – 9.0",
    hint_rain: "ਆਮ ਰੇਂਜ: 20 – 3000 mm",
    placeholder_n: "ਜਿਵੇਂ: 90",
    placeholder_p: "ਜਿਵੇਂ: 42",
    placeholder_k: "ਜਿਵੇਂ: 43",
    placeholder_temp: "ਜਿਵੇਂ: 20.9",
    placeholder_hum: "ਜਿਵੇਂ: 82",
    placeholder_ph: "ਜਿਵੇਂ: 6.5",
    placeholder_rain: "ਜਿਵੇਂ: 202"
  }
};

function getTranslatedCommodity(name, lang) {
  const normalized = String(name).trim().toLowerCase();
  return COMMODITY_TRANSLATIONS[lang]?.[normalized] || name;
}

function getTranslatedLocation(loc, lang) {
  const normalized = String(loc).trim().toLowerCase();
  return LOCATION_TRANSLATIONS[lang]?.[normalized] || loc;
}

function changeLanguage(langCode) {
  localStorage.setItem('cropiq_lang', langCode);
  
  // Sync selector elements
  const desktopSelector = document.getElementById('langSelect');
  const mobileSelector = document.getElementById('mobileLangSelect');
  if (desktopSelector) desktopSelector.value = langCode;
  if (mobileSelector) mobileSelector.value = langCode;

  const t = TRANSLATIONS[langCode];
  if (!t) return;

  // Perform translation re-writes
  const writeText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.innerText = text;
  };

  // Navbars
  document.querySelectorAll('.nav-links a[href="#predict"], .mobile-menu a[href="#predict"]').forEach(el => el.innerText = t.nav_predict);
  document.querySelectorAll('.nav-links a[href="#results"], .mobile-menu a[href="#results"]').forEach(el => el.innerText = t.nav_results);
  document.querySelectorAll('.nav-links a[href="#footer"], .mobile-menu a[href="#footer"]').forEach(el => el.innerText = t.nav_about);

  // Tabs buttons
  writeText('soil-tab-btn', t.soil_tab);
  writeText('disease-tab-btn', t.disease_tab);
  writeText('mandi-tab-btn', t.mandi_tab);

  // Soil Advisor fields
  document.querySelector('#soilTabContent .section-title').innerText = t.title;
  document.querySelector('#soilTabContent .section-sub').innerText = t.subtitle;
  document.querySelector('#soilTabContent .section-label').innerText = t.step_input;
  const predictBtnText = document.querySelector('#predictBtn .btn-text');
  if (predictBtnText) {
    const textNodes = Array.from(predictBtnText.childNodes).filter(n => n.nodeType === Node.TEXT_NODE);
    if (textNodes.length > 0) {
      textNodes[textNodes.length - 1].nodeValue = ` ${t.btn_predict}`;
    } else {
      predictBtnText.appendChild(document.createTextNode(t.btn_predict));
    }
  }
  
  // Predictions results titles
  document.querySelector('#results .section-label').innerText = t.step_results;
  document.querySelector('#results .section-title').innerText = t.results_title;
  document.querySelector('#results .section-sub').innerText = t.results_sub;
  
  // Advisory titles
  document.querySelector('#advisoryWrap .section-label').innerText = t.advisory_step;
  document.querySelector('#advisoryWrap .section-title').innerText = t.advisory_title;
  document.querySelector('#advisoryWrap .section-sub').innerText = t.advisory_sub;

  // Disease tab elements
  writeText('lblStepDisease', t.lbl_step_disease);
  writeText('lblTitleDisease', t.lbl_title_disease);
  writeText('lblSubDisease', t.lbl_sub_disease);
  writeText('lblUploadClick', t.lbl_upload_click);
  writeText('lblUploadFormats', t.lbl_upload_formats);

  // Mandi tab elements
  writeText('lblStepMandi', t.lbl_step_mandi);
  writeText('lblTitleMandi', t.lbl_title_mandi);
  writeText('lblSubMandi', t.lbl_sub_mandi);

  // Webcam Button
  writeText('webcamBtnText', t.btn_webcam);

  // Placeholders
  const nInput = document.getElementById('nitrogen');
  const pInput = document.getElementById('phosphorus');
  const kInput = document.getElementById('potassium');
  const tInput = document.getElementById('temperature');
  const hInput = document.getElementById('humidity');
  const phInput = document.getElementById('ph');
  const rInput = document.getElementById('rainfall');

  if (nInput) nInput.placeholder = t.placeholder_n;
  if (pInput) pInput.placeholder = t.placeholder_p;
  if (kInput) kInput.placeholder = t.placeholder_k;
  if (tInput) tInput.placeholder = t.placeholder_temp;
  if (hInput) hInput.placeholder = t.placeholder_hum;
  if (phInput) phInput.placeholder = t.placeholder_ph;
  if (rInput) rInput.placeholder = t.placeholder_rain;

  // Typical Range Hints
  writeText('hintN', t.hint_n);
  writeText('hintP', t.hint_p);
  writeText('hintK', t.hint_k);
  writeText('hintTemp', t.hint_temp);
  writeText('hintHum', t.hint_hum);
  writeText('hintPh', t.hint_ph);
  writeText('hintRain', t.hint_rain);

  // Live Mandi Prices list re-rendering
  if (lastFetchedMandiPrices && lastFetchedMandiPrices.length > 0) {
    renderMandiList(lastFetchedMandiPrices);
  }
}


// =======================
// 🩺 AI LEAF DISEASE PREDICTION
// =======================
let selectedDiseaseFile = null;
let previewObjectUrl = null;
const ALLOWED_UPLOAD_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

function revokePreviewUrl() {
  if (previewObjectUrl) {
    URL.revokeObjectURL(previewObjectUrl);
    previewObjectUrl = null;
  }
}

function triggerFileInput() {
  document.getElementById('diseaseFile').click();
}

function handleFileSelect(event) {
  const file = event.target.files[0];
  if (!file) return;

  if (!ALLOWED_UPLOAD_TYPES.has((file.type || '').toLowerCase())) {
    showError('Unsupported image format. Please select a JPG, PNG, or WEBP image.');
    event.target.value = '';
    return;
  }
  if (file.size === 0 || file.size > MAX_UPLOAD_BYTES) {
    showError('Image file must be non-empty and under 5MB.');
    event.target.value = '';
    return;
  }

  hideError();
  selectedDiseaseFile = file;
  revokePreviewUrl();
  previewObjectUrl = URL.createObjectURL(file);
  document.getElementById('leafPreview').src = previewObjectUrl;
  document.getElementById('uploadZone').style.display = 'none';
  document.getElementById('previewArea').style.display = 'block';
}

function clearDiseaseTab() {
  selectedDiseaseFile = null;
  revokePreviewUrl();
  document.getElementById('leafPreview').removeAttribute('src');
  document.getElementById('diseaseFile').value = '';
  document.getElementById('uploadZone').style.display = 'block';
  document.getElementById('previewArea').style.display = 'none';
  document.getElementById('diseaseResultCard').style.display = 'none';
}

async function submitDiseaseDiagnosis() {
  if (!selectedDiseaseFile) return;

  if (!isLoggedIn()) {
    showLoginModal();
    return;
  }

  const btn = document.getElementById('diagnoseBtn');
  const spinner = document.getElementById('diagnoseSpinner');
  btn.disabled = true;
  if (spinner) spinner.style.display = 'inline-flex';

  const formData = new FormData();
  formData.append('file', selectedDiseaseFile);

  try {
    const response = await fetchWithRetry(`${API_URL}/predict-disease`, {
      method: 'POST',
      headers: getAuthHeaders(false),
      body: formData
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.detail || "Diagnosis failed");

    // Render diagnostic card (textContent prevents XSS)
    document.getElementById('diseaseResultCard').style.display = 'block';
    document.getElementById('diseaseName').textContent = String(data.disease ?? '');
    document.getElementById('diseaseConfidence').textContent = `${data.confidence ?? 0}%`;
    document.getElementById('diseaseRemedy').textContent = String(data.remedy ?? '');

    if (data.metrics) {
      document.getElementById('metricGreen').textContent = `${data.metrics.green_pct ?? 0}%`;
      document.getElementById('metricYellow').textContent = `${data.metrics.yellow_pct ?? 0}%`;
      document.getElementById('metricNecrosis').textContent = `${data.metrics.necrosis_pct ?? 0}%`;
    }

    // Apply color coding based on status
    const card = document.getElementById('diseaseResultCard');
    if (data.status === 'optimal') {
      card.style.borderLeftColor = '#16a34a';
    } else if (data.status === 'warning') {
      card.style.borderLeftColor = '#ca8a04';
    } else {
      card.style.borderLeftColor = '#b91c1c';
    }

    // Scroll results into view
    card.scrollIntoView({ behavior: 'smooth' });

  } catch (err) {
    console.error("Diagnosis error:", err);
    showError(err.message || "Fungal diagnosis failed.");
  } finally {
    btn.disabled = false;
    if (spinner) spinner.style.display = 'none';
  }
}

// =======================
// 📈 MANDI PRICES LOADER
// =======================
let lastFetchedMandiPrices = [];

function renderMandiList(prices) {
  const grid = document.getElementById('mandiPricesGrid');
  if (!grid) return;
  grid.replaceChildren();

  const currentLang = localStorage.getItem('cropiq_lang') || 'en';

  prices.forEach(p => {
    const card = document.createElement('div');
    card.className = 'mandi-card';

    const isUp = p.trend === 'up';
    const header = document.createElement('div');
    header.className = 'mandi-header';

    const titleWrap = document.createElement('div');
    const commodityEl = document.createElement('h3');
    commodityEl.className = 'mandi-commodity';
    commodityEl.textContent = String(getTranslatedCommodity(p.commodity, currentLang) ?? '');

    const locEl = document.createElement('span');
    locEl.className = 'mandi-location';
    locEl.textContent = `${getTranslatedLocation(p.mandi, currentLang)}, ${getTranslatedLocation(p.state, currentLang)}`;

    titleWrap.appendChild(commodityEl);
    titleWrap.appendChild(locEl);

    const trendBadge = document.createElement('span');
    trendBadge.className = `mandi-trend-badge ${isUp ? 'trend-up' : 'trend-down'}`;
    trendBadge.textContent = isUp ? '▲ UP' : '▼ DOWN';

    header.appendChild(titleWrap);
    header.appendChild(trendBadge);

    const avg = Number(p.avg) || 0;
    const min = Number(p.min) || 0;
    const max = Number(p.max) || 0;

    const row = document.createElement('div');
    row.className = 'mandi-prices-row';

    const leftCol = document.createElement('div');
    const avgLbl = document.createElement('span');
    avgLbl.className = 'mandi-price-lbl';
    avgLbl.textContent = 'Average Price';
    const avgVal = document.createElement('div');
    avgVal.className = 'mandi-price-val';
    avgVal.textContent = `₹${avg} `;
    const unitSpan = document.createElement('span');
    unitSpan.style.cssText = 'font-size:0.7rem; font-weight:500; opacity:0.6;';
    unitSpan.textContent = '/ quintal';
    avgVal.appendChild(unitSpan);
    const avgKg = document.createElement('div');
    avgKg.style.cssText = 'font-size:0.75rem; font-weight:600; color:var(--marigold-500); margin-top:2px;';
    avgKg.textContent = `(₹${(avg / 100).toFixed(2)} / kg)`;
    leftCol.appendChild(avgLbl);
    leftCol.appendChild(avgVal);
    leftCol.appendChild(avgKg);

    const rightCol = document.createElement('div');
    rightCol.style.textAlign = 'right';
    const rangeLbl = document.createElement('span');
    rangeLbl.className = 'mandi-price-lbl';
    rangeLbl.textContent = 'Range (Min - Max)';
    const rangeVal = document.createElement('div');
    rangeVal.style.cssText = 'font-size:0.85rem; font-weight:600; margin-top:2px;';
    rangeVal.textContent = `₹${min} - ₹${max}`;
    const rangeKg = document.createElement('span');
    rangeKg.style.cssText = 'font-size:0.68rem; opacity:0.6;';
    rangeKg.textContent = `(₹${(min / 100).toFixed(1)} - ₹${(max / 100).toFixed(1)} / kg)`;
    rightCol.appendChild(rangeLbl);
    rightCol.appendChild(rangeVal);
    rightCol.appendChild(rangeKg);

    row.appendChild(leftCol);
    row.appendChild(rightCol);

    card.appendChild(header);
    card.appendChild(row);
    grid.appendChild(card);
  });
}

async function fetchMandiPrices() {
  if (!isLoggedIn()) {
    showLoginModal();
    return;
  }

  const grid = document.getElementById('mandiPricesGrid');
  const loadingDiv = document.createElement('div');
  loadingDiv.style.cssText = 'grid-column:1/-1; text-align:center; padding:40px; color:var(--gray-500); font-weight:600;';
  loadingDiv.textContent = 'Loading fresh market feeds... ⏳';
  grid.replaceChildren(loadingDiv);

  try {
    const response = await fetchWithRetry(`${API_URL}/market-prices`, {
      method: 'GET',
      headers: getAuthHeaders()
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.detail || "Could not retrieve market rates");

    lastFetchedMandiPrices = Array.isArray(data.prices) ? data.prices : [];
    renderMandiList(lastFetchedMandiPrices);

  } catch (err) {
    const errDiv = document.createElement('div');
    errDiv.style.cssText = 'grid-column:1/-1; text-align:center; padding:40px; color:#b91c1c; font-weight:600;';
    errDiv.textContent = `Error: ${err.message || 'Could not retrieve market rates'}`;
    grid.replaceChildren(errDiv);
  }
}

// =======================
// 📷 WEB CAMERA STREAM CONTROLLER
// =======================
let activeVideoStream = null;

function startCameraStream() {
  const container = document.getElementById('cameraContainer');
  const video = document.getElementById('cameraVideo');
  if (!container || !video) return;

  navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
    .then(stream => {
      activeVideoStream = stream;
      video.srcObject = stream;
      container.style.display = 'flex';
      container.scrollIntoView({ behavior: 'smooth' });
    })
    .catch(err => {
      console.error("Camera access failed:", err);
      showError("Camera access blocked or unavailable. Please upload a file instead.");
    });
}

function stopCameraStream() {
  const container = document.getElementById('cameraContainer');
  const video = document.getElementById('cameraVideo');
  if (video) video.srcObject = null;
  if (activeVideoStream) {
    activeVideoStream.getTracks().forEach(track => track.stop());
    activeVideoStream = null;
  }
  if (container) container.style.display = 'none';
}

function captureCameraPhoto() {
  const video = document.getElementById('cameraVideo');
  if (!video || !activeVideoStream) return;

  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth || 640;
  canvas.height = video.videoHeight || 480;

  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

  canvas.toBlob(blob => {
    if (!blob) return;

    const capturedFile = new File([blob], "captured_leaf.jpg", { type: "image/jpeg" });
    selectedDiseaseFile = capturedFile;

    const preview = document.getElementById('leafPreview');
    const previewArea = document.getElementById('previewArea');
    if (preview && previewArea) {
      revokePreviewUrl();
      previewObjectUrl = URL.createObjectURL(capturedFile);
      preview.src = previewObjectUrl;
      previewArea.style.display = 'block';
    }

    stopCameraStream();
    submitDiseaseDiagnosis();

  }, 'image/jpeg', 0.95);
}

// =======================
// INITIALISE & REGISTER SW
// =======================
document.addEventListener('DOMContentLoaded', () => {
  // Hide error banner on startup
  hideError();

  // Bind UI event listeners (CSP-safe — no inline event attributes)
  document.getElementById('langSelect')?.addEventListener('change', (e) => changeLanguage(e.target.value));
  document.getElementById('mobileLangSelect')?.addEventListener('change', (e) => changeLanguage(e.target.value));
  document.getElementById('soil-tab-btn')?.addEventListener('click', () => switchTab('soil-tab'));
  document.getElementById('disease-tab-btn')?.addEventListener('click', () => switchTab('disease-tab'));
  document.getElementById('mandi-tab-btn')?.addEventListener('click', () => switchTab('mandi-tab'));
  document.getElementById('weatherBtn')?.addEventListener('click', handleWeatherDetect);
  document.getElementById('probeBtn')?.addEventListener('click', handleProbeSimulate);
  document.getElementById('predictBtn')?.addEventListener('click', handlePredict);
  document.getElementById('resetBtn')?.addEventListener('click', handleReset);
  document.getElementById('captureBtn')?.addEventListener('click', captureCameraPhoto);
  document.getElementById('closeCameraBtn')?.addEventListener('click', stopCameraStream);
  document.getElementById('uploadZone')?.addEventListener('click', triggerFileInput);
  document.getElementById('diseaseFile')?.addEventListener('change', handleFileSelect);
  document.getElementById('webcamBtn')?.addEventListener('click', startCameraStream);
  document.getElementById('diagnoseBtn')?.addEventListener('click', submitDiseaseDiagnosis);
  document.getElementById('cancelDiseaseBtn')?.addEventListener('click', clearDiseaseTab);
  document.getElementById('speakDiseaseBtn')?.addEventListener('click', () => speakText('diseaseResultCard'));
  document.getElementById('refreshMandiBtn')?.addEventListener('click', fetchMandiPrices);
  document.getElementById('loginRequiredModal')?.addEventListener('click', closeLoginModalOnOverlay);
  document.getElementById('closeLoginModalBtn')?.addEventListener('click', closeLoginRequiredModal);

  // Load language settings
  const cachedLang = localStorage.getItem('cropiq_lang') || 'en';
  changeLanguage(cachedLang);

  // Drag and drop event bindings
  const dropZone = document.getElementById('uploadZone');
  if (dropZone) {
    ['dragenter', 'dragover'].forEach(eventName => {
      dropZone.addEventListener(eventName, (e) => {
        e.preventDefault();
        dropZone.style.background = 'var(--green-50)';
        dropZone.style.borderColor = 'var(--green-500)';
      }, false);
    });

    ['dragleave', 'drop'].forEach(eventName => {
      dropZone.addEventListener(eventName, (e) => {
        e.preventDefault();
        dropZone.style.background = 'var(--gray-50)';
        dropZone.style.borderColor = 'var(--green-300)';
      }, false);
    });

    dropZone.addEventListener('drop', (e) => {
      const dt = e.dataTransfer;
      const files = dt.files;
      if (files.length) {
        handleFileSelect({ target: { files: files } });
      }
    }, false);
  }

  // Unregister active service workers to prevent caching/loading issues during updates
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations().then(registrations => {
      for (let registration of registrations) {
        registration.unregister().then(() => {
          console.log('🗑️ Active ServiceWorker unregistered.');
        });
      }
    }).catch(err => {
      console.warn('SW unregistration failed:', err);
    });
  }
});
