/**
 * ══════════════════════════════════════════════════════════════════════════
 *  HAZARD ZONE PREDICTION DASHBOARD — Frontend Logic
 *  Handles: Leaflet maps, single prediction, batch processing,
 *           KML/Excel download, tab switching, file upload,
 *           theme toggle, feedback form
 * ══════════════════════════════════════════════════════════════════════════
 */

// ── Global State ────────────────────────────────────────────────────────────
let singleMap = null;
let batchMap  = null;
let singleCircles = [];
let batchCircles  = [];
let batchData = [];
let uploadedBatchData = [];
let selectedBatchIndex = null;

// ── Constants ───────────────────────────────────────────────────────────────
const DEFAULT_LAT = -6.134392;
const DEFAULT_LON = 106.897561;
const DEFAULT_ZOOM = 13;

const ZONE_STYLES = {
    red:    { color: '#E50914', fillColor: '#E50914', fillOpacity: 0.18, weight: 2, dashArray: null },
    orange: { color: '#FF6B00', fillColor: '#FF6B00', fillOpacity: 0.14, weight: 2, dashArray: '6 4' },
    yellow: { color: '#FFB800', fillColor: '#FFB800', fillOpacity: 0.10, weight: 2, dashArray: '4 6' },
};

// ── Basemap Definitions ─────────────────────────────────────────────────────
// Each entry is a factory function so we can create independent instances
// for the single map and batch map simultaneously.
const BASEMAP_CONFIG = {
    'Street': {
        url:  'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        opts: { maxZoom: 19, subdomains: 'abc',
                attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' },
    },
    'Satellite': {
        url:  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        opts: { maxZoom: 19,
                attribution: '© Esri, Maxar, Earthstar Geographics' },
    },
    'Dark': {
        url:  'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
        opts: { maxZoom: 19, subdomains: 'abcd', attribution: '© CartoDB' },
    },
    'Light': {
        url:  'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
        opts: { maxZoom: 19, subdomains: 'abcd', attribution: '© CartoDB' },
    },
};
const DEFAULT_BASEMAP = 'Street';

// ── Plume Geometry (ALOHA-style asymmetric dispersion) ──────────────────────
// Crosswind half-width as a fraction of downwind distance, per Pasquill–Gifford
// stability class. A = very unstable (wide plume), F = stable (narrow plume).
const STABILITY_CROSSWIND_FACTOR = {
    'A': 0.45, '1': 0.45,
    'B': 0.38, '2': 0.38,
    'C': 0.30, '3': 0.30,
    'D': 0.22, '4': 0.22,
    'E': 0.16, '5': 0.16,
    'F': 0.12, '6': 0.12,
};
const POLYGON_RESOLUTION = 128;     // points around the polygon perimeter
const METERS_PER_DEG_LAT = 111320;

// ── Utility Functions ───────────────────────────────────────────────────────

function showLoading() {
    document.getElementById('loading-overlay').classList.remove('hidden');
}

function hideLoading() {
    document.getElementById('loading-overlay').classList.add('hidden');
}

function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.add('removing');
        setTimeout(() => toast.remove(), 300);
    }, 4000);
}

function calculateSpillPoolRadius(rateIn, tEff, thickness) {
    const rateM3PerHour = parseFloat(rateIn);
    const durationHours = parseFloat(tEff) / 60;
    const thicknessM = parseFloat(thickness) / 1000;

    if (!isFinite(rateM3PerHour) || !isFinite(durationHours) || !isFinite(thicknessM)) return 0;
    if (rateM3PerHour <= 0 || durationHours <= 0 || thicknessM <= 0) return 0;

    const volumeM3 = rateM3PerHour * durationHours;
    const areaM2 = volumeM3 / thicknessM;
    return Math.sqrt(areaM2 / Math.PI);
}

// ── Plume Polygon Builder ───────────────────────────────────────────────────

/**
 * Build an ALOHA-style capsule plume around a spill point.
 * The source cap uses the spill pool radius from A = V_spill / h, so every
 * zone starts from the same pool area and only differs in downwind distance.
 *
 * Wind direction follows meteorological convention — the direction the wind
 * is coming FROM. So windDirDeg = 90° means wind from the East → plume to West.
 *
 * @param {number} centerLat  - spill latitude
 * @param {number} centerLon  - spill longitude
 * @param {number} radius     - predicted hazard radius in metres (= downwind distance)
 * @param {number} windDirDeg - wind direction in degrees (0=N, 90=E, 180=S, 270=W)
 * @param {string} stability  - stability class 'A'..'F' (or numeric 1..6)
 * @param {number} poolRadius - spill pool radius in metres
 * @returns {Array<[number, number]>} list of [lat, lon] forming the polygon
 */
function buildStadiumPolygon(centerLat, centerLon, radius, windDirDeg, stability, poolRadius) {
    if (!radius || radius <= 0) return [];

    const key = (stability || 'D').toString().toUpperCase();
    const crossFactor = STABILITY_CROSSWIND_FACTOR[key] ?? 0.22;

    const D = radius;                         // maximum downwind extent
    const sourceRadius = parseFloat(poolRadius);
    const W = (isFinite(sourceRadius) && sourceRadius > 0)
        ? sourceRadius
        : D * crossFactor;                    // fallback for old requests
    const centerlineLen = Math.max(D - W, 0); // front cap reaches the predicted endpoint

    // Geographic unit vectors for downwind (where the plume goes) and crosswind.
    // Compass 0°=N, 90°=E, plume goes opposite to wind source.
    const windRad   = (windDirDeg || 0) * Math.PI / 180;
    const ex_down   = -Math.sin(windRad);
    const ey_down   = -Math.cos(windRad);
    const ex_cross  =  Math.cos(windRad);
    const ey_cross  = -Math.sin(windRad);

    const cosLat = Math.cos(centerLat * Math.PI / 180);
    const mPerDegLon = METERS_PER_DEG_LAT * Math.max(cosLat, 1e-6);

    const points = [];
    const addLocalPoint = (xLocal, yLocal) => {
        const eastM  = xLocal * ex_down  + yLocal * ex_cross;
        const northM = xLocal * ey_down  + yLocal * ey_cross;

        const lat = centerLat + northM / METERS_PER_DEG_LAT;
        const lon = centerLon + eastM  / mPerDegLon;
        points.push([lat, lon]);
    };

    const capSteps = Math.max(24, Math.floor(POLYGON_RESOLUTION / 2));

    addLocalPoint(0, W);
    addLocalPoint(centerlineLen, W);

    for (let i = 1; i <= capSteps; i++) {
        const theta = (Math.PI / 2) - (Math.PI * i / capSteps);
        addLocalPoint(
            centerlineLen + W * Math.cos(theta),
            W * Math.sin(theta)
        );
    }

    addLocalPoint(0, -W);

    for (let i = 1; i <= capSteps; i++) {
        const theta = (-Math.PI / 2) - (Math.PI * i / capSteps);
        addLocalPoint(
            W * Math.cos(theta),
            W * Math.sin(theta)
        );
    }
    return points;
}

// ── Theme Manager ───────────────────────────────────────────────────────────

function getCurrentTheme() {
    return document.documentElement.getAttribute('data-theme') || 'dark';
}

function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('hz-theme', theme);
    // Map basemap is now user-controlled via the layer switcher, not tied to UI theme
}

function initThemeToggle() {
    const savedTheme = localStorage.getItem('hz-theme') || 'dark';
    setTheme(savedTheme);

    const toggleBtn = document.getElementById('theme-toggle');
    if (toggleBtn) {
        toggleBtn.addEventListener('click', () => {
            const current = getCurrentTheme();
            setTheme(current === 'dark' ? 'light' : 'dark');
        });
    }
}

// ── Map Manager ─────────────────────────────────────────────────────────────

function initMap(containerId) {
    const map = L.map(containerId, {
        zoomControl: true,
        scrollWheelZoom: true,
    }).setView([DEFAULT_LAT, DEFAULT_LON], DEFAULT_ZOOM);

    // Build a fresh set of tile layer instances for this map
    const baseLayers = {};
    for (const [name, cfg] of Object.entries(BASEMAP_CONFIG)) {
        baseLayers[name] = L.tileLayer(cfg.url, cfg.opts);
    }

    // Add default basemap
    baseLayers[DEFAULT_BASEMAP].addTo(map);

    // Layer switcher panel (top-right, collapses to icon)
    L.control.layers(baseLayers, null, {
        position: 'topright',
        collapsed: true,
    }).addTo(map);

    observeMapSize(map, containerId);

    return { map };
}

function syncMapSize(map, attempts = 3) {
    if (!map) return Promise.resolve();

    return new Promise(resolve => {
        let remaining = attempts;
        const tick = () => {
            map.invalidateSize({ pan: false, debounceMoveend: true });
            remaining -= 1;

            if (remaining <= 0) {
                resolve();
                return;
            }

            requestAnimationFrame(() => setTimeout(tick, 80));
        };

        requestAnimationFrame(tick);
    });
}

function observeMapSize(map, containerId) {
    const container = document.getElementById(containerId);
    if (!container || typeof ResizeObserver === 'undefined') return;

    let frameId = null;
    const observer = new ResizeObserver(() => {
        if (frameId !== null) cancelAnimationFrame(frameId);
        frameId = requestAnimationFrame(() => {
            frameId = null;
            map.invalidateSize({ pan: false, debounceMoveend: true });
        });
    });

    observer.observe(container);
}

function drawZones(map, shapesArr, lat, lng, red, orange, yellow, windDir, stability, poolRadius) {
    clearZones(shapesArr);

    const wDir = (windDir === undefined || windDir === null || isNaN(windDir)) ? 90 : windDir;
    const stab = stability || 'D';

    const zones = [
        { radius: yellow, style: ZONE_STYLES.yellow, label: 'Caution' },
        { radius: orange, style: ZONE_STYLES.orange, label: 'Warning' },
        { radius: red,    style: ZONE_STYLES.red,    label: 'Danger' },
    ];

    zones.forEach(z => {
        if (z.radius <= 0) return;
        const coords = buildStadiumPolygon(lat, lng, z.radius, wDir, stab, poolRadius);
        if (coords.length === 0) return;

        const polygon = L.polygon(coords, { ...z.style }).addTo(map);
        polygon.bindTooltip(`${z.label}: ${z.radius.toFixed(1)}m`, {
            permanent: false,
            direction: 'top',
            className: 'zone-tooltip',
        });
        shapesArr.push(polygon);
    });

    // Center pin (spill point)
    const pin = L.circleMarker([lat, lng], {
        radius: 5,
        fillColor: '#fff',
        fillOpacity: 0.9,
        color: '#E50914',
        weight: 2,
    }).addTo(map);
    pin.bindTooltip('Spill Point', { permanent: false, direction: 'top' });
    shapesArr.push(pin);

    // Wind direction arrow — small arrow pointing in the downwind direction
    const maxRadius = Math.max(red, orange, yellow);
    if (maxRadius > 0) {
        const arrowLen = maxRadius * 0.15;
        const windRad = wDir * Math.PI / 180;
        const cosLat = Math.cos(lat * Math.PI / 180);
        // Tail of arrow = upwind side, head = downwind side
        const headLat = lat + (-Math.cos(windRad) * arrowLen) / METERS_PER_DEG_LAT;
        const headLon = lng + (-Math.sin(windRad) * arrowLen) / (METERS_PER_DEG_LAT * Math.max(cosLat, 1e-6));
        const arrow = L.polyline([[lat, lng], [headLat, headLon]], {
            color: '#7DD3FC',
            weight: 3,
            opacity: 0.85,
            dashArray: '4 3',
        }).addTo(map);
        arrow.bindTooltip('Wind direction', { permanent: false, direction: 'top' });
        shapesArr.push(arrow);
    }

    // Fit bounds to the largest plume polygon (with a little padding margin)
    if (maxRadius > 0) {
        const fitCoords = buildStadiumPolygon(lat, lng, maxRadius * 1.15, wDir, stab, poolRadius);
        if (fitCoords.length > 0) {
            map.fitBounds(L.latLngBounds(fitCoords), { padding: [30, 30], maxZoom: 16 });
        }
    }
}

function clearZones(shapesArr) {
    shapesArr.forEach(s => s.remove());
    shapesArr.length = 0;
}

// ── Manual Batch Table ──────────────────────────────────────────────────────

const MANUAL_COLUMNS = [
    { key: 'wind',      type: 'number', min: 0,   max: 50,   step: 0.1, default: 3    },
    { key: 'temp',      type: 'number', min: -10, max: 55,   step: 0.1, default: 27   },
    { key: 'stability', type: 'select', options: ['A','B','C','D','E','F'], default: 'F' },
    { key: 'rate_in',   type: 'number', min: 0,   max: null, step: 1,   default: 350  },
    { key: 't_eff',     type: 'number', min: 0,   max: null, step: 0.1, default: 15   },
    { key: 'thickness', type: 'number', min: 0,   max: null, step: 0.1, default: 10   },
    { key: 'lat',       type: 'number', min: -90, max: 90,   step: 'any', default: DEFAULT_LAT },
    { key: 'lon',       type: 'number', min: -180,max: 180,  step: 'any', default: DEFAULT_LON },
    { key: 'wind_dir',  type: 'select', options: ['0','45','90','135','180','225','270','315'], default: '270' },
];

function createManualRow(rowIndex, values = {}) {
    const tr = document.createElement('tr');
    tr.dataset.row = rowIndex;

    const tdNum = document.createElement('td');
    tdNum.className = 'row-num';
    tdNum.textContent = rowIndex + 1;
    tr.appendChild(tdNum);

    MANUAL_COLUMNS.forEach(col => {
        const td = document.createElement('td');
        let input;
        if (col.type === 'select') {
            input = document.createElement('select');
            input.className = 'manual-cell-select';
            const selectedValue = values[col.key] !== undefined ? String(values[col.key]) : String(col.default);
            col.options.forEach(opt => {
                const o = document.createElement('option');
                o.value = opt;
                o.textContent = opt;
                if (String(opt) === selectedValue) o.selected = true;
                input.appendChild(o);
            });
        } else {
            input = document.createElement('input');
            input.type = 'number';
            input.className = 'manual-cell-input';
            input.value = values[col.key] !== undefined && values[col.key] !== null ? values[col.key] : col.default;
            input.step = col.step;
            if (col.min !== null) input.min = col.min;
            if (col.max !== null) input.max = col.max;
        }
        input.dataset.col = col.key;
        td.appendChild(input);
        tr.appendChild(td);
    });

    const tdDel = document.createElement('td');
    const btnDel = document.createElement('button');
    btnDel.className = 'row-delete-btn';
    btnDel.textContent = 'x';
    btnDel.title = 'Hapus baris';
    btnDel.addEventListener('click', () => { tr.remove(); reindexManualRows(); });
    tdDel.appendChild(btnDel);
    tr.appendChild(tdDel);

    return tr;
}

function reindexManualRows() {
    document.querySelectorAll('#manual-tbody tr').forEach((tr, i) => {
        tr.dataset.row = i;
        const numCell = tr.querySelector('.row-num');
        if (numCell) numCell.textContent = i + 1;
    });
}

function readManualTableRows() {
    const rows = [];
    document.querySelectorAll('#manual-tbody tr').forEach(tr => {
        const row = {};
        MANUAL_COLUMNS.forEach(col => {
            const input = tr.querySelector(`[data-col="${col.key}"]`);
            if (!input) return;
            if (col.type === 'select') {
                row[col.key] = input.value;
            } else {
                const val = parseFloat(input.value);
                if (isNaN(val)) throw new Error(`Nilai tidak valid di salah satu kolom`);
                row[col.key] = val;
            }
        });
        rows.push(row);
    });
    return rows;
}

function rowValue(row, key, fallback = null) {
    const value = row[key];
    if (value === undefined || value === null || value === '') return fallback;
    return value;
}

function getBatchRowLat(row) {
    const value = parseFloat(rowValue(row, 'Latitude', document.getElementById('batch-lat').value));
    return isFinite(value) ? value : DEFAULT_LAT;
}

function getBatchRowLon(row) {
    const value = parseFloat(rowValue(row, 'Longitude', document.getElementById('batch-lon').value));
    return isFinite(value) ? value : DEFAULT_LON;
}

function getBatchRowWindDir(row) {
    const value = parseFloat(rowValue(row, 'Wind Direction', document.getElementById('batch-wind-dir').value));
    return isFinite(value) ? value : 270;
}

function buildKmlPayloadFromBatchRow(row) {
    const rateIn = parseFloat(row['Rate In (kL/jam)']) || 0;
    const tEff = parseFloat(row['T_eff (menit)']) || 0;
    const thickness = parseFloat(row['Thickness (mm)']) || 0;
    return {
        red: parseFloat(row['Zone Red (m)']) || 0,
        orange: parseFloat(row['Zone orange (m)']) || 0,
        yellow: parseFloat(row['Zone yellow (m)']) || 0,
        lat: getBatchRowLat(row),
        lon: getBatchRowLon(row),
        wind_dir: getBatchRowWindDir(row),
        stability: row['Stability'] || 'D',
        rate_in: rateIn,
        t_eff: tEff,
        thickness,
        pool_radius: calculateSpillPoolRadius(rateIn, tEff, thickness),
    };
}

function setActiveBatchMethod(method) {
    document.querySelectorAll('.batch-method-tab').forEach(tab => {
        const active = tab.dataset.method === method;
        tab.classList.toggle('active', active);
    });
    document.getElementById('batch-panel-manual').classList.toggle('hidden', method !== 'manual');
    document.getElementById('batch-panel-upload').classList.toggle('hidden', method !== 'upload');
}

function importRecordsToManualTable(records) {
    const tbody = document.getElementById('manual-tbody');
    tbody.innerHTML = '';
    records.forEach((row, idx) => {
        tbody.appendChild(createManualRow(idx, {
            wind: row['Wind (m/s)'],
            temp: row['Temp (C)'],
            stability: row['Stability'],
            rate_in: row['Rate In (kL/jam)'],
            t_eff: row['T_eff (menit)'],
            thickness: row['Thickness (mm)'],
            lat: rowValue(row, 'Latitude', DEFAULT_LAT),
            lon: rowValue(row, 'Longitude', DEFAULT_LON),
            wind_dir: rowValue(row, 'Wind Direction', 270),
        }));
    });
    if (!records.length) tbody.appendChild(createManualRow(0));
    setActiveBatchMethod('manual');
    showToast(`Imported ${records.length} row(s) to manual table`);
}

function finalizeBatchResults(data) {
    batchData = data.data || [];
    selectedBatchIndex = null;
    const selectedKmlBtn = document.getElementById('btn-download-selected-kml');
    if (selectedKmlBtn) selectedKmlBtn.disabled = true;
    renderBatchTable(batchData);
    renderBatchSummary(batchData);
    document.getElementById('batch-results').classList.remove('hidden');

    if (!batchMap) batchMap = initMap('batch-map').map;
    setTimeout(() => {
        batchMap.invalidateSize();
        if (batchData.length) viewRowOnMap(0);
    }, 150);

    document.getElementById('row-counter').textContent = `${data.total_rows} rows`;
}

function initBatchMethodTabs() {
    const tabs = document.querySelectorAll('.batch-method-tab');
    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            setActiveBatchMethod(tab.dataset.method);
        });
    });
}

function initManualTable() {
    const tbody = document.getElementById('manual-tbody');
    for (let i = 0; i < 3; i++) tbody.appendChild(createManualRow(i));

    document.getElementById('btn-add-row').addEventListener('click', () => {
        const count = tbody.querySelectorAll('tr').length;
        const row = createManualRow(count);
        tbody.appendChild(row);
        row.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });

    document.getElementById('btn-clear-rows').addEventListener('click', () => {
        tbody.innerHTML = '';
        tbody.appendChild(createManualRow(0));
    });

    document.getElementById('btn-generate-manual').addEventListener('click', async () => {
        let rows;
        try { rows = readManualTableRows(); } catch (err) {
            showToast(err.message, 'error'); return;
        }
        if (rows.length === 0) { showToast('Tambahkan minimal satu baris data', 'error'); return; }

        const model = document.querySelector('#model-select-manual input[name="model-manual"]:checked').value;
        const predictionRows = rows.map(row => ({
            wind: row.wind,
            temp: row.temp,
            stability: row.stability,
            rate_in: row.rate_in,
            t_eff: row.t_eff,
            thickness: row.thickness,
        }));

        showLoading();
        try {
            const resp = await fetch('/predict-batch-json', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ rows: predictionRows, model }),
            });
            const data = await resp.json();
            if (!data.success) throw new Error(data.error || 'Prediksi gagal');

            data.data = data.data.map((row, idx) => ({
                ...row,
                Latitude: rows[idx]?.lat ?? DEFAULT_LAT,
                Longitude: rows[idx]?.lon ?? DEFAULT_LON,
                'Wind Direction': rows[idx]?.wind_dir ?? 270,
            }));

            finalizeBatchResults(data);
            showToast(`Prediksi selesai untuk ${data.total_rows} skenario`);
        } catch (err) {
            showToast(err.message, 'error');
        } finally {
            hideLoading();
        }
    });
}

// ── Tab Controller ──────────────────────────────────────────────────────────

function initTabs() {
    const tabs = document.querySelectorAll('.nav-tab');
    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            const target = tab.dataset.tab;

            tabs.forEach(t => {
                t.classList.remove('active');
                t.setAttribute('aria-selected', 'false');
            });
            tab.classList.add('active');
            tab.setAttribute('aria-selected', 'true');

            document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
            document.getElementById(`panel-${target}`).classList.add('active');

            setTimeout(() => {
                if (target === 'single' && singleMap) singleMap.invalidateSize();
                if (target === 'batch') {
                    if (!batchMap) {
                        batchMap = initMap('batch-map').map;
                    }
                    batchMap.invalidateSize();
                }
            }, 100);
        });
    });
}

// ── Single Prediction ───────────────────────────────────────────────────────

function initSinglePrediction() {
    const form = document.getElementById('predict-form');

    form.addEventListener('submit', async (e) => {
        e.preventDefault();

        const model     = form.querySelector('input[name="model"]:checked').value;
        const stability = document.getElementById('input-stability').value;
        const windDir   = parseFloat(document.getElementById('input-wind-dir').value);
        const payload = {
            model,
            temp:      parseFloat(document.getElementById('input-temp').value),
            wind:      parseFloat(document.getElementById('input-wind').value),
            stability: stability,
            rate_in:   parseFloat(document.getElementById('input-rate').value),
            t_eff:     parseFloat(document.getElementById('input-teff').value),
            thickness: parseFloat(document.getElementById('input-thickness').value),
        };

        const lat = parseFloat(document.getElementById('input-lat').value) || DEFAULT_LAT;
        const lon = parseFloat(document.getElementById('input-lon').value) || DEFAULT_LON;
        const poolRadius = calculateSpillPoolRadius(
            payload.rate_in,
            payload.t_eff,
            payload.thickness
        );

        showLoading();

        try {
            const resp = await fetch('/predict', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });

            const data = await resp.json();

            if (!data.success) {
                throw new Error(data.error || 'Prediction failed');
            }

            updateResultCards(data.zones);
            await syncMapSize(singleMap);

            drawZones(singleMap, singleCircles, lat, lon,
                data.zones.red, data.zones.orange, data.zones.yellow,
                windDir, stability, poolRadius);
            syncMapSize(singleMap);

            document.getElementById('map-legend').style.display = 'flex';

            window._lastPrediction = {
                ...data.zones, lat, lon,
                wind_dir: windDir,
                stability: stability,
                pool_radius: poolRadius,
                rate_in: payload.rate_in,
                t_eff: payload.t_eff,
                thickness: payload.thickness,
            };

            showToast('Prediction complete');

        } catch (err) {
            showToast(err.message, 'error');
        } finally {
            hideLoading();
        }
    });
}

function updateResultCards(zones) {
    const section = document.getElementById('result-section');
    section.classList.remove('hidden');

    const cards = section.querySelectorAll('.zone-card');
    cards.forEach(c => {
        c.style.animation = 'none';
        c.offsetHeight;
        c.style.animation = '';
    });

    document.getElementById('val-red').textContent    = zones.red.toFixed(2);
    document.getElementById('val-orange').textContent  = zones.orange.toFixed(2);
    document.getElementById('val-yellow').textContent  = zones.yellow.toFixed(2);
}

// ── KML Download ────────────────────────────────────────────────────────────

function initKMLDownload() {
    document.getElementById('btn-download-kml').addEventListener('click', async () => {
        const pred = window._lastPrediction;
        if (!pred) {
            showToast('Run a prediction first', 'error');
            return;
        }

        const rateIn = parseFloat(document.getElementById('input-rate').value);
        const tEff = parseFloat(document.getElementById('input-teff').value);
        const thickness = parseFloat(document.getElementById('input-thickness').value);
        const lat = parseFloat(document.getElementById('input-lat').value) || DEFAULT_LAT;
        const lon = parseFloat(document.getElementById('input-lon').value) || DEFAULT_LON;
        const windDir = parseFloat(document.getElementById('input-wind-dir').value);
        const stability = document.getElementById('input-stability').value;
        const poolRadius = calculateSpillPoolRadius(rateIn, tEff, thickness);
        const kmlPayload = {
            ...pred,
            lat,
            lon,
            wind_dir: windDir,
            stability,
            rate_in: rateIn,
            t_eff: tEff,
            thickness,
            pool_radius: poolRadius,
        };

        try {
            const resp = await fetch('/download-kml', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(kmlPayload),
            });

            if (!resp.ok) throw new Error('KML generation failed');

            const blob = await resp.blob();
            downloadBlob(blob, 'hazard_zones.kml');
            showToast('KML file downloaded');

        } catch (err) {
            showToast(err.message, 'error');
        }
    });
}

// ── Batch Processing ────────────────────────────────────────────────────────

function initBatchProcessing() {
    const uploadZone   = document.getElementById('upload-zone');
    const fileInput    = document.getElementById('file-input');
    const btnUpload    = document.getElementById('btn-upload');
    const fileNameEl   = document.getElementById('upload-filename');
    const btnImport    = document.getElementById('btn-import-upload-manual');

    let selectedFile = null;

    uploadZone.addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', (e) => {
        selectedFile = e.target.files[0];
        if (selectedFile) {
            uploadedBatchData = [];
            btnImport.disabled = true;
            if (selectedFile.size > 5 * 1024 * 1024) {
                showToast('File terlalu besar. Maksimal 5 MB.', 'error');
                selectedFile = null;
                fileInput.value = '';
                btnUpload.disabled = true;
                fileNameEl.textContent = '';
                return;
            }
            fileNameEl.textContent = selectedFile.name;
            btnUpload.disabled = false;
        }
    });

    uploadZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        uploadZone.classList.add('dragging');
    });
    uploadZone.addEventListener('dragleave', () => {
        uploadZone.classList.remove('dragging');
    });
    uploadZone.addEventListener('drop', (e) => {
        e.preventDefault();
        uploadZone.classList.remove('dragging');
        selectedFile = e.dataTransfer.files[0];
        if (selectedFile) {
            uploadedBatchData = [];
            btnImport.disabled = true;
            if (selectedFile.size > 5 * 1024 * 1024) {
                showToast('File terlalu besar. Maksimal 5 MB.', 'error');
                selectedFile = null;
                btnUpload.disabled = true;
                fileNameEl.textContent = '';
                return;
            }
            fileNameEl.textContent = selectedFile.name;
            btnUpload.disabled = false;
        }
    });

    btnImport.addEventListener('click', () => {
        if (!uploadedBatchData.length) {
            showToast('Process a file first', 'error');
            return;
        }
        importRecordsToManualTable(uploadedBatchData);
    });

    btnUpload.addEventListener('click', async () => {
        if (!selectedFile) return;

        const model = document.querySelector('#model-select-batch input[name="model-batch"]:checked').value;
        const formData = new FormData();
        formData.append('file', selectedFile);
        formData.append('model', model);

        showLoading();

        try {
            const resp = await fetch('/upload', {
                method: 'POST',
                body: formData,
            });

            const data = await resp.json();

            if (!data.success) throw new Error(data.error || 'Processing failed');

            uploadedBatchData = data.data;
            btnImport.disabled = false;
            finalizeBatchResults(data);
            showToast(`Processed ${data.total_rows} scenarios`);

        } catch (err) {
            showToast(err.message, 'error');
        } finally {
            hideLoading();
        }
    });
}

function renderBatchSummary(records) {
    const grid = document.getElementById('batch-summary-grid');
    if (!grid) return;
    grid.innerHTML = '';
    if (!records.length) return;

    const nums = (key) => records.map(r => parseFloat(r[key]) || 0);
    const redVals = nums('Zone Red (m)');
    const orangeVals = nums('Zone orange (m)');
    const yellowVals = nums('Zone yellow (m)');
    const maxYellow = Math.max(...yellowVals);
    const maxRed = Math.max(...redVals);
    const riskIdx = yellowVals.indexOf(maxYellow);
    const avg = (arr) => arr.reduce((sum, v) => sum + v, 0) / arr.length;

    const items = [
        { label: 'Total Scenario', value: records.length },
        { label: 'Max Red Zone', value: `${maxRed.toFixed(2)} m` },
        { label: 'Max Yellow Zone', value: `${maxYellow.toFixed(2)} m` },
        { label: 'Avg Yellow Zone', value: `${avg(yellowVals).toFixed(2)} m` },
        { label: 'Highest Risk Row', value: `#${riskIdx + 1}` },
        { label: 'Avg Orange Zone', value: `${avg(orangeVals).toFixed(2)} m` },
    ];

    items.forEach(item => {
        const div = document.createElement('div');
        div.className = 'batch-summary-item';
        div.innerHTML = `<span>${item.label}</span><strong>${item.value}</strong>`;
        grid.appendChild(div);
    });
}

function renderBatchTable(records) {
    const table = document.getElementById('batch-table');
    const thead = table.querySelector('thead tr');
    const tbody = table.querySelector('tbody');

    thead.innerHTML = '';
    tbody.innerHTML = '';

    if (!records.length) return;

    const displayCols = [
        '#', 'Wind (m/s)', 'Temp (C)', 'Stability',
        'Rate In (kL/jam)', 'T_eff (menit)', 'Thickness (mm)',
        'Latitude', 'Longitude', 'Wind Direction',
        'Zone Red (m)', 'Zone orange (m)', 'Zone yellow (m)', 'Actions'
    ];
    displayCols.forEach(col => {
        const th = document.createElement('th');
        th.textContent = col;
        thead.appendChild(th);
    });

    records.forEach((row, idx) => {
        const tr = document.createElement('tr');
        tr.dataset.index = idx;

        const tdNum = document.createElement('td');
        tdNum.textContent = idx + 1;
        tdNum.style.fontFamily = 'Inter, sans-serif';
        tdNum.style.color = 'var(--text-muted)';
        tr.appendChild(tdNum);

        ['Wind (m/s)', 'Temp (C)', 'Stability', 'Rate In (kL/jam)', 'T_eff (menit)', 'Thickness (mm)', 'Latitude', 'Longitude', 'Wind Direction'].forEach(key => {
            const td = document.createElement('td');
            td.textContent = row[key] !== undefined && row[key] !== null && row[key] !== '' ? row[key] : '-';
            tr.appendChild(td);
        });

        const zoneCols = [
            { key: 'Zone Red (m)',    cls: 'col-red' },
            { key: 'Zone orange (m)', cls: 'col-orange' },
            { key: 'Zone yellow (m)', cls: 'col-yellow' },
        ];
        zoneCols.forEach(({ key, cls }) => {
            const td = document.createElement('td');
            td.className = cls;
            td.textContent = row[key] !== undefined ? parseFloat(row[key]).toFixed(2) : '-';
            tr.appendChild(td);
        });

        const tdAction = document.createElement('td');
        tdAction.className = 'batch-action-cell';
        const btn = document.createElement('button');
        btn.className = 'view-btn';
        btn.textContent = 'View';
        btn.title = 'View on map';
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            viewRowOnMap(idx);
        });
        tdAction.appendChild(btn);

        const btnKml = document.createElement('button');
        btnKml.className = 'view-btn';
        btnKml.textContent = 'KML';
        btnKml.title = 'Download KML for this row';
        btnKml.addEventListener('click', (e) => {
            e.stopPropagation();
            downloadBatchRowKML(idx);
        });
        tdAction.appendChild(btnKml);
        tr.appendChild(tdAction);

        tr.addEventListener('click', () => viewRowOnMap(idx));

        tbody.appendChild(tr);
    });
}

function viewRowOnMap(idx) {
    const row = batchData[idx];
    if (!row) return;

    selectedBatchIndex = idx;
    const selectedKmlBtn = document.getElementById('btn-download-selected-kml');
    if (selectedKmlBtn) selectedKmlBtn.disabled = false;

    const lat = getBatchRowLat(row);
    const lon = getBatchRowLon(row);
    const windDir = getBatchRowWindDir(row);
    const stability = row['Stability'] || 'D';

    const red    = parseFloat(row['Zone Red (m)'])    || 0;
    const orange = parseFloat(row['Zone orange (m)']) || 0;
    const yellow = parseFloat(row['Zone yellow (m)']) || 0;
    const poolRadius = calculateSpillPoolRadius(
        row['Rate In (kL/jam)'],
        row['T_eff (menit)'],
        row['Thickness (mm)']
    );

    drawZones(batchMap, batchCircles, lat, lon, red, orange, yellow, windDir, stability, poolRadius);

    document.getElementById('batch-map-legend').style.display = 'flex';

    document.querySelectorAll('#batch-table tbody tr').forEach(tr => tr.classList.remove('active-row'));
    const activeRow = document.querySelector(`#batch-table tbody tr[data-index="${idx}"]`);
    if (activeRow) {
        activeRow.classList.add('active-row');
        activeRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
}

// ── Excel Download ──────────────────────────────────────────────────────────

async function downloadBatchRowKML(idx) {
    const row = batchData[idx];
    if (!row) {
        showToast('Select a batch row first', 'error');
        return;
    }

    try {
        const resp = await fetch('/download-kml', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(buildKmlPayloadFromBatchRow(row)),
        });

        if (!resp.ok) throw new Error('KML generation failed');

        const blob = await resp.blob();
        downloadBlob(blob, `hazard_zones_row_${idx + 1}.kml`);
        showToast(`KML downloaded for row ${idx + 1}`);
    } catch (err) {
        showToast(err.message, 'error');
    }
}

function initBatchKMLDownloads() {
    const selectedBtn = document.getElementById('btn-download-selected-kml');
    const allBtn = document.getElementById('btn-download-batch-kml');

    if (selectedBtn) {
        selectedBtn.addEventListener('click', () => {
            if (selectedBatchIndex === null) {
                showToast('Select a batch row first', 'error');
                return;
            }
            downloadBatchRowKML(selectedBatchIndex);
        });
    }

    if (allBtn) {
        allBtn.addEventListener('click', async () => {
            if (!batchData.length) {
                showToast('No batch data to export', 'error');
                return;
            }

            showLoading();
            try {
                const normalizedData = batchData.map(row => ({
                    ...row,
                    Latitude: getBatchRowLat(row),
                    Longitude: getBatchRowLon(row),
                    'Wind Direction': getBatchRowWindDir(row),
                }));
                const resp = await fetch('/download-batch-kml', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ data: normalizedData }),
                });

                if (!resp.ok) throw new Error('Batch KML generation failed');

                const blob = await resp.blob();
                downloadBlob(blob, 'hazard_zones_batch.kml');
                showToast('Batch KML downloaded');
            } catch (err) {
                showToast(err.message, 'error');
            } finally {
                hideLoading();
            }
        });
    }
}

function initExcelDownload() {
    document.getElementById('btn-download-excel').addEventListener('click', async () => {
        if (!batchData.length) {
            showToast('No batch data to export', 'error');
            return;
        }

        const model = document.querySelector('#model-select-batch input[name="model-batch"]:checked').value;

        showLoading();
        try {
            const exportData = batchData.map(row => ({
                ...row,
                Latitude: getBatchRowLat(row),
                Longitude: getBatchRowLon(row),
                'Wind Direction': getBatchRowWindDir(row),
            }));
            const resp = await fetch('/download-excel', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ data: exportData, model }),
            });

            if (!resp.ok) throw new Error('Excel generation failed');

            const blob = await resp.blob();
            downloadBlob(blob, `hazard_zones_batch_${model}.xlsx`);
            showToast('Excel file downloaded');

        } catch (err) {
            showToast(err.message, 'error');
        } finally {
            hideLoading();
        }
    });
}

// ── Feedback Form ───────────────────────────────────────────────────────────

function initFeedbackForm() {
    const form = document.getElementById('feedback-form');
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        e.preventDefault();

        const payload = {
            name:    document.getElementById('fb-name').value.trim(),
            email:   document.getElementById('fb-email').value.trim(),
            type:    document.getElementById('fb-type').value,
            message: document.getElementById('fb-message').value.trim(),
        };

        if (!payload.name || !payload.email || !payload.message) {
            showToast('Please fill in all fields', 'error');
            return;
        }

        showLoading();

        try {
            const resp = await fetch('/feedback', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });

            const data = await resp.json();

            if (!data.success) throw new Error(data.error || 'Failed to send feedback');

            showToast('Feedback sent successfully! Thank you.');
            form.reset();

        } catch (err) {
            showToast(err.message, 'error');
        } finally {
            hideLoading();
        }
    });
}

// ── File Download Helper ────────────────────────────────────────────────────

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }, 100);
}

// ── Initialization ──────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
    // Theme first (before map init so tiles match)
    initThemeToggle();

    // Init single map
    singleMap = initMap('map').map;

    // Init features
    initTabs();
    initSinglePrediction();
    initKMLDownload();
    initBatchMethodTabs();
    initManualTable();
    initBatchProcessing();
    initBatchKMLDownloads();
    initExcelDownload();
    initFeedbackForm();
    initRegParams();
});

// ── Regression Model Parameters ─────────────────────────────────────────────

function initRegParams() {
    // Collapsible toggle
    const trigger  = document.getElementById('reg-params-toggle');
    const content  = document.getElementById('reg-params-content');
    if (!trigger || !content) return;

    trigger.addEventListener('click', () => {
        const expanded = trigger.getAttribute('aria-expanded') === 'true';
        trigger.setAttribute('aria-expanded', String(!expanded));
        content.classList.toggle('open', !expanded);
    });

    // View tabs (original / standardized)
    let currentView = 'original';
    let cachedParams = null;

    document.querySelectorAll('.params-view-tab').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.params-view-tab').forEach(b => {
                b.classList.remove('active');
                b.style.background = 'transparent';
                b.style.color = 'var(--text-secondary)';
            });
            btn.classList.add('active');
            btn.style.background = 'var(--accent)';
            btn.style.color = '#fff';

            currentView = btn.dataset.view;
            if (cachedParams) renderParamsTable(cachedParams, currentView);

            const scalerInfo = document.getElementById('reg-scaler-info');
            if (scalerInfo) scalerInfo.style.display = currentView === 'standardized' ? 'block' : 'none';
        });
    });

    // Fetch params from backend
    fetch('/model-params')
        .then(r => r.json())
        .then(data => {
            if (!data.success) return;
            cachedParams = data;
            renderParamsTable(data, currentView);
            renderScalerInfo(data);
        })
        .catch(() => {
            const tbody = document.getElementById('reg-params-tbody');
            if (tbody) tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--text-muted);padding:16px;">Gagal memuat parameter model.</td></tr>';
        });
}

function fmt(val) {
    const n = Number(val);
    const cls = n >= 0 ? 'positive' : 'negative';
    return `<span class="${cls}">${n >= 0 ? '+' : ''}${n.toFixed(4)}</span>`;
}

function renderParamsTable(data, view) {
    const isOriginal = view === 'original';
    const coef = isOriginal ? data.coef_original : data.coef_standardized;
    const intercept = isOriginal ? data.intercept_original : data.intercept_standardized;

    // Header
    const theadRow = document.getElementById('reg-params-thead-row');
    theadRow.innerHTML = '<th style="text-align:left;padding:8px 12px;border-bottom:2px solid var(--border-default);color:var(--text-muted);font-weight:600;">Parameter</th>';
    data.targets.forEach(t => {
        theadRow.innerHTML += `<th style="text-align:right;padding:8px 12px;border-bottom:2px solid var(--border-default);color:var(--text-muted);font-weight:600;">${t}</th>`;
    });

    // Body — one row per feature
    const tbody = document.getElementById('reg-params-tbody');
    let html = '';
    data.features.forEach((feat, fi) => {
        html += `<tr>
            <td>${feat}</td>
            ${data.targets.map((_, ti) => `<td style="text-align:right;">${fmt(coef[ti][fi])}</td>`).join('')}
        </tr>`;
    });

    // Intercept row
    html += `<tr class="intercept-row">
        <td>Intercept (β₀)</td>
        ${intercept.map(v => `<td style="text-align:right;">${fmt(v)}</td>`).join('')}
    </tr>`;

    tbody.innerHTML = html;
}

function renderScalerInfo(data) {
    const tbody = document.getElementById('reg-scaler-tbody');
    if (!tbody) return;
    tbody.innerHTML = data.features.map((feat, i) =>
        `<tr>
            <td style="padding:5px 10px;border-bottom:1px solid var(--border-subtle);">${feat}</td>
            <td style="text-align:right;padding:5px 10px;border-bottom:1px solid var(--border-subtle);">${Number(data.scaler_mean[i]).toFixed(4)}</td>
            <td style="text-align:right;padding:5px 10px;border-bottom:1px solid var(--border-subtle);">${Number(data.scaler_scale[i]).toFixed(4)}</td>
        </tr>`
    ).join('');
}
