"""
Hazard Zone Prediction Dashboard — Flask Backend
Predicts fuel vapor dispersion zones using 3 pre-trained ML models.
"""

import os
import io
import math
import numpy as np
import pandas as pd
import joblib
from datetime import datetime
from flask import Flask, render_template, request, jsonify, send_file

# ── TensorFlow (for ANN model) ──────────────────────────────────────────────
os.environ['TF_CPP_MIN_LOG_LEVEL'] = '3'  # Suppress TF warnings
import tensorflow as tf

# ── Flask App ────────────────────────────────────────────────────────────────
app = Flask(__name__)

# ── Constants ────────────────────────────────────────────────────────────────
MODEL_DIR = os.path.join(os.path.dirname(__file__), 'models')
FEATURE_COLUMNS = [
    'Wind (m/s)', 'Temp (C)', 'Stability',
    'Rate In (kL/jam)', 'T_eff (menit)', 'Thickness (mm)'
]
ZONE_COLUMNS = ['Zone Red (m)', 'Zone orange (m)', 'Zone yellow (m)']
OPTIONAL_BATCH_COLUMNS = ['Latitude', 'Longitude', 'Wind Direction']
STABILITY_MAP = {'A': 1, 'B': 2, 'C': 3, 'D': 4, 'E': 5, 'F': 6}

# ── Load Models & Preprocessors at Startup ───────────────────────────────────
print("[*] Loading models and preprocessors...")

preprocessor_rf_reg = joblib.load(os.path.join(MODEL_DIR, 'preprocessor_fase1.pkl'))
preprocessor_ann    = joblib.load(os.path.join(MODEL_DIR, 'preprocessor_X_ann.pkl'))
scaler_y_ann        = joblib.load(os.path.join(MODEL_DIR, 'scaler_Y_ann.pkl'))

rf_model  = joblib.load(os.path.join(MODEL_DIR, 'random_forest_model.pkl'))
reg_model = joblib.load(os.path.join(MODEL_DIR, 'model_regresi_multivariat.pkl'))
ann_model = tf.keras.models.load_model(os.path.join(MODEL_DIR, 'ann_model.h5'), compile=False)

print("[OK] All models loaded successfully.")


# ── Helper Functions ─────────────────────────────────────────────────────────

def build_input_dataframe(params: dict) -> pd.DataFrame:
    """Build a single-row DataFrame from input parameters."""
    stability = params.get('stability', 'A')
    if isinstance(stability, str) and stability.upper() in STABILITY_MAP:
        stability = STABILITY_MAP[stability.upper()]
    else:
        stability = int(stability)

    row = {
        'Wind (m/s)':      float(params['wind']),
        'Temp (C)':        float(params['temp']),
        'Stability':       stability,
        'Rate In (kL/jam)': float(params['rate_in']),
        'T_eff (menit)':   float(params['t_eff']),
        'Thickness (mm)':  float(params['thickness']),
    }
    return pd.DataFrame([row], columns=FEATURE_COLUMNS)


def predict_zones(df: pd.DataFrame, model_choice: str) -> np.ndarray:
    """
    Run prediction on a DataFrame of inputs.
    Returns array of shape (n, 3) with [red, orange, yellow] in meters.
    """
    if model_choice == 'ann':
        X_scaled = preprocessor_ann.transform(df)
        y_scaled = ann_model.predict(X_scaled, verbose=0)
        y_meters = scaler_y_ann.inverse_transform(y_scaled)
    elif model_choice == 'rf':
        X_scaled = preprocessor_rf_reg.transform(df)
        y_meters = rf_model.predict(X_scaled)
    else:  # regression
        X_scaled = preprocessor_rf_reg.transform(df)
        y_meters = reg_model.predict(X_scaled)

    return np.clip(y_meters, 0, None)


# Crosswind half-width factor per Pasquill–Gifford stability class.
# Keep in sync with STABILITY_CROSSWIND_FACTOR in static/js/main.js
STABILITY_CROSSWIND_FACTOR = {
    'A': 0.45, 'B': 0.38, 'C': 0.30,
    'D': 0.22, 'E': 0.16, 'F': 0.12,
}
KML_POLYGON_RESOLUTION = 128
METERS_PER_DEG_LAT = 111320.0


def calculate_spill_pool_radius(rate_in, t_eff, thickness):
    """Calculate spill pool radius from A = V_spill / h."""
    try:
        rate_m3_per_hour = float(rate_in)
        duration_hours = float(t_eff) / 60.0
        thickness_m = float(thickness) / 1000.0
    except (TypeError, ValueError):
        return 0.0

    if not all(math.isfinite(v) for v in [rate_m3_per_hour, duration_hours, thickness_m]):
        return 0.0
    if rate_m3_per_hour <= 0 or duration_hours <= 0 or thickness_m <= 0:
        return 0.0

    volume_m3 = rate_m3_per_hour * duration_hours
    area_m2 = volume_m3 / thickness_m
    return math.sqrt(area_m2 / math.pi)


def build_stadium_polygon(center_lat, center_lon, radius, wind_dir_deg, stability, pool_radius=None):
    """
    Build an ALOHA-style capsule plume polygon.
    Returns a list of (lat, lon) tuples for a circular source cap swept along
    the downwind axis into a rounded front cap.

    Wind direction follows meteorological convention (where wind comes FROM):
    0°=N, 90°=E, 180°=S, 270°=W. The plume extends in the opposite direction.
    """
    if not radius or radius <= 0:
        return []

    D = float(radius)
    pool_width = float(pool_radius) if pool_radius is not None else 0.0
    if math.isfinite(pool_width) and pool_width > 0:
        W = pool_width
    else:
        key = (str(stability).upper() if stability is not None else 'D')
        cross_factor = STABILITY_CROSSWIND_FACTOR.get(key, 0.22)
        W = D * cross_factor
    centerline_len = max(D - W, 0.0)

    wind_rad = math.radians(wind_dir_deg or 0.0)
    ex_down  = -math.sin(wind_rad)
    ey_down  = -math.cos(wind_rad)
    ex_cross =  math.cos(wind_rad)
    ey_cross = -math.sin(wind_rad)

    cos_lat = math.cos(math.radians(center_lat))
    m_per_deg_lon = METERS_PER_DEG_LAT * max(cos_lat, 1e-6)

    points = []

    def add_local_point(x_local, y_local):
        east_m = x_local * ex_down + y_local * ex_cross
        north_m = x_local * ey_down + y_local * ey_cross
        lat = center_lat + north_m / METERS_PER_DEG_LAT
        lon = center_lon + east_m / m_per_deg_lon
        points.append((lat, lon))

    cap_steps = max(24, KML_POLYGON_RESOLUTION // 2)

    add_local_point(0.0, W)
    add_local_point(centerline_len, W)

    for i in range(1, cap_steps + 1):
        theta = (math.pi / 2) - (math.pi * i / cap_steps)
        add_local_point(
            centerline_len + W * math.cos(theta),
            W * math.sin(theta)
        )

    add_local_point(0.0, -W)

    for i in range(1, cap_steps + 1):
        theta = (-math.pi / 2) - (math.pi * i / cap_steps)
        add_local_point(
            W * math.cos(theta),
            W * math.sin(theta)
        )

    return points


def resolve_kml_pool_radius(radii, stability, pool_radius=None):
    if pool_radius is not None:
        pool_radius = float(pool_radius)
        if math.isfinite(pool_radius) and pool_radius > 0:
            return pool_radius

    positive_radii = [float(r) for r in radii if float(r) > 0]
    if not positive_radii:
        return None

    key = (str(stability).upper() if stability is not None else 'D')
    cross_factor = STABILITY_CROSSWIND_FACTOR.get(key, 0.22)
    return min(positive_radii) * cross_factor


def generate_kml_bytes(radii, center_lat, center_lon, wind_dir_deg=90.0, stability='D', pool_radius=None):
    """Generate KML content as bytes for download (ALOHA-style capsule plumes)."""
    pool_radius = resolve_kml_pool_radius(radii, stability, pool_radius)
    kml_header = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<kml xmlns="http://www.opengis.net/kml/2.2">\n'
        '  <Document>\n'
        '    <name>Hazard Zone Prediction</name>\n'
        f'    <description>Uniform source pool radius: {pool_radius or 0:.2f} m</description>\n'
    )
    kml_footer = '  </Document>\n</kml>\n'

    # KML colors are aaBBGGRR
    colors = ['990000FF', '990080FF', '9900FFFF']  # Red, Orange, Yellow
    names  = ['Zone Red (Danger)', 'Zone Orange (Warning)', 'Zone Yellow (Caution)']

    kml_content = ""
    for i in [2, 1, 0]:  # Draw largest first so it sits underneath
        radius = radii[i]
        points = build_stadium_polygon(center_lat, center_lon, radius, wind_dir_deg, stability, pool_radius)
        if not points:
            continue

        # Close the ring by repeating the first point
        ring_points = points + [points[0]]
        coords_str = " ".join(f"{lon},{lat},0" for lat, lon in ring_points)

        kml_content += (
            f'    <Placemark>\n'
            f'      <name>{names[i]}</name>\n'
            f'      <Style>\n'
            f'        <LineStyle><color>{colors[i]}</color><width>2</width></LineStyle>\n'
            f'        <PolyStyle><color>{colors[i]}</color></PolyStyle>\n'
            f'      </Style>\n'
            f'      <Polygon>\n'
            f'        <outerBoundaryIs><LinearRing><coordinates>\n'
            f'              {coords_str}\n'
            f'        </coordinates></LinearRing></outerBoundaryIs>\n'
            f'      </Polygon>\n'
            f'    </Placemark>\n'
        )

    return (kml_header + kml_content + kml_footer).encode('utf-8')


def safe_float(value, default):
    try:
        value = float(value)
        return value if math.isfinite(value) else default
    except (TypeError, ValueError):
        return default


def generate_batch_kml_bytes(records):
    """Generate a KML document containing one folder per batch row."""
    kml_header = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<kml xmlns="http://www.opengis.net/kml/2.2">\n'
        '  <Document>\n'
        '    <name>Hazard Zone Batch Prediction</name>\n'
    )
    kml_footer = '  </Document>\n</kml>\n'

    colors = ['990000FF', '990080FF', '9900FFFF']
    names = ['Zone Red (Danger)', 'Zone Orange (Warning)', 'Zone Yellow (Caution)']
    content = ''

    for row_idx, row in enumerate(records, start=1):
        radii = [
            float(row.get('Zone Red (m)', 0) or 0),
            float(row.get('Zone orange (m)', 0) or 0),
            float(row.get('Zone yellow (m)', 0) or 0),
        ]
        lat = safe_float(row.get('Latitude'), -6.134392)
        lon = safe_float(row.get('Longitude'), 106.897561)
        wind_dir = safe_float(row.get('Wind Direction'), 270)
        stability = row.get('Stability', 'D')
        pool_radius = calculate_spill_pool_radius(
            row.get('Rate In (kL/jam)', 0),
            row.get('T_eff (menit)', 0),
            row.get('Thickness (mm)', 0)
        )

        content += f'    <Folder>\n      <name>Scenario {row_idx}</name>\n'
        for zone_idx in [2, 1, 0]:
            points = build_stadium_polygon(lat, lon, radii[zone_idx], wind_dir, stability, pool_radius)
            if not points:
                continue
            ring_points = points + [points[0]]
            coords_str = " ".join(f"{p_lon},{p_lat},0" for p_lat, p_lon in ring_points)
            content += (
                f'      <Placemark>\n'
                f'        <name>{names[zone_idx]}</name>\n'
                f'        <Style>\n'
                f'          <LineStyle><color>{colors[zone_idx]}</color><width>2</width></LineStyle>\n'
                f'          <PolyStyle><color>{colors[zone_idx]}</color></PolyStyle>\n'
                f'        </Style>\n'
                f'        <Polygon>\n'
                f'          <outerBoundaryIs><LinearRing><coordinates>\n'
                f'                {coords_str}\n'
                f'          </coordinates></LinearRing></outerBoundaryIs>\n'
                f'        </Polygon>\n'
                f'      </Placemark>\n'
            )
        content += '    </Folder>\n'

    return (kml_header + content + kml_footer).encode('utf-8')


def prepare_batch_dataframe(df_raw: pd.DataFrame) -> pd.DataFrame:
    """
    Normalize an uploaded DataFrame to match the expected feature columns.
    Handles various column naming conventions.
    """
    df = df_raw.copy()

    # Normalize column names — strip whitespace
    df.columns = [str(c).strip() for c in df.columns]
    original_columns = list(df.columns)

    # Attempt to map common CSV column names to our standard names
    col_map = {}
    for col in df.columns:
        cl = col.lower().replace('°', '').replace('(', '').replace(')', '').strip()
        compact = cl.replace('_', '').replace('-', '').replace(' ', '')
        if ('wind' in cl and ('dir' in cl or 'arah' in cl or 'direction' in cl)) or compact in ['winddirection', 'arahangin']:
            col_map[col] = 'Wind Direction'
        elif cl in ['lat', 'latitude'] or 'latitude' in cl:
            col_map[col] = 'Latitude'
        elif cl in ['lon', 'lng', 'long', 'longitude'] or 'longitude' in cl:
            col_map[col] = 'Longitude'
        elif 'wind' in cl:
            col_map[col] = 'Wind (m/s)'
        elif 'temp' in cl and 'zone' not in cl:
            col_map[col] = 'Temp (C)'
        elif 'stab' in cl:
            col_map[col] = 'Stability'
        elif 'rate' in cl and 'in' in cl and 'm3' not in cl:
            col_map[col] = 'Rate In (kL/jam)'
        elif 't_eff' in cl or 'teff' in cl:
            col_map[col] = 'T_eff (menit)'
        elif 'thick' in cl:
            col_map[col] = 'Thickness (mm)'

    df.rename(columns=col_map, inplace=True)

    # Ensure all required columns exist
    missing = [c for c in FEATURE_COLUMNS if c not in df.columns]
    if missing:
        raise ValueError(
            "Missing required columns: "
            f"{', '.join(missing)}. "
            "Required columns are: "
            f"{', '.join(FEATURE_COLUMNS)}. "
            "Optional columns for per-row map preview/KML: "
            f"{', '.join(OPTIONAL_BATCH_COLUMNS)}. "
            "Columns detected: "
            f"{', '.join(map(str, original_columns)) or '(none)'}."
        )

    # Encode stability
    if df['Stability'].dtype == object:
        df['Stability'] = df['Stability'].astype(str).str.strip().str.upper().map(STABILITY_MAP)

    invalid_stability = df['Stability'].isna() | ~df['Stability'].isin(STABILITY_MAP.values())
    if invalid_stability.any():
        bad_rows = (df.index[invalid_stability] + 2).astype(str).tolist()
        raise ValueError(f"Invalid Stability value at spreadsheet row(s): {', '.join(bad_rows[:10])}. Use A, B, C, D, E, or F.")

    for col in FEATURE_COLUMNS:
        df[col] = pd.to_numeric(df[col], errors='raise')

    for col in OPTIONAL_BATCH_COLUMNS:
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors='coerce')

    return df


# ── Routes ───────────────────────────────────────────────────────────────────

@app.route('/')
def index():
    return render_template('index.html')


@app.route('/predict', methods=['POST'])
def predict():
    """Single prediction endpoint."""
    try:
        data = request.get_json()
        model_choice = data.get('model', 'ann')
        df_input = build_input_dataframe(data)
        result = predict_zones(df_input, model_choice)

        zones = {
            'red':    round(float(result[0][0]), 2),
            'orange': round(float(result[0][1]), 2),
            'yellow': round(float(result[0][2]), 2),
        }
        return jsonify({'success': True, 'zones': zones})

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 400


@app.route('/upload', methods=['POST'])
def upload():
    """Batch processing endpoint — CSV or XLSX upload."""
    try:
        file = request.files.get('file')
        model_choice = request.form.get('model', 'ann')

        if file is None:
            return jsonify({'success': False, 'error': 'No file uploaded'}), 400

        filename = file.filename.lower()
        if filename.endswith('.csv'):
            # Try semicolon first (common in this project), fallback to comma
            content = file.read()
            try:
                df_raw = pd.read_csv(io.BytesIO(content), sep=';', encoding='latin1')
                if len(df_raw.columns) <= 2:
                    df_raw = pd.read_csv(io.BytesIO(content), sep=',', encoding='latin1')
            except Exception:
                df_raw = pd.read_csv(io.BytesIO(content), encoding='latin1')
        elif filename.endswith('.xlsx') or filename.endswith('.xls'):
            df_raw = pd.read_excel(file)
        else:
            return jsonify({'success': False, 'error': 'Unsupported file format. Use CSV or XLSX.'}), 400

        df_features = prepare_batch_dataframe(df_raw)
        df_input = df_features[FEATURE_COLUMNS].copy()
        results = predict_zones(df_input, model_choice)

        # Build response with input + predictions
        output_cols = FEATURE_COLUMNS + [c for c in OPTIONAL_BATCH_COLUMNS if c in df_features.columns]
        df_output = df_features[output_cols].copy()
        df_output['Zone Red (m)']    = np.round(results[:, 0], 2)
        df_output['Zone orange (m)'] = np.round(results[:, 1], 2)
        df_output['Zone yellow (m)'] = np.round(results[:, 2], 2)

        # Convert stability back to letter for display
        inv_map = {v: k for k, v in STABILITY_MAP.items()}
        df_output['Stability'] = df_output['Stability'].map(inv_map).fillna(df_output['Stability'])
        df_output = df_output.astype(object).where(pd.notna(df_output), None)

        records = df_output.to_dict(orient='records')
        return jsonify({
            'success': True,
            'total_rows': len(records),
            'data': records,
        })

    except ValueError as ve:
        return jsonify({'success': False, 'error': str(ve)}), 400
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/download-template', methods=['GET'])
def download_template():
    """Return a sample Excel template for batch upload."""
    sample_data = {
        'Wind (m/s)':       [3.0,  2.0,  3.5],
        'Temp (C)':         [27.0, 32.0, 25.0],
        'Stability':        ['F',  'D',  'F'],
        'Rate In (kL/jam)': [350,  400,  150],
        'T_eff (menit)':    [15,   10,   3],
        'Thickness (mm)':   [10,   15,   8],
        'Latitude':         [-6.134392, -6.134392, -6.134392],
        'Longitude':        [106.897561, 106.897561, 106.897561],
        'Wind Direction':   [270, 90, 180],
    }
    df = pd.DataFrame(sample_data)

    output = io.BytesIO()
    with pd.ExcelWriter(output, engine='openpyxl') as writer:
        df.to_excel(writer, index=False, sheet_name='Batch Input')
        ws = writer.sheets['Batch Input']
        for col in ws.columns:
            max_len = max(len(str(cell.value or '')) for cell in col)
            ws.column_dimensions[col[0].column_letter].width = max_len + 4
    output.seek(0)

    return send_file(
        output,
        mimetype='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        as_attachment=True,
        download_name='batch_template.xlsx'
    )


MANUAL_KEY_MAP = {
    'wind':      'Wind (m/s)',
    'temp':      'Temp (C)',
    'stability': 'Stability',
    'rate_in':   'Rate In (kL/jam)',
    't_eff':     'T_eff (menit)',
    'thickness': 'Thickness (mm)',
    'lat':       'Latitude',
    'lon':       'Longitude',
    'wind_dir':  'Wind Direction',
}


@app.route('/predict-batch-json', methods=['POST'])
def predict_batch_json():
    """Batch prediction from a JSON array (manual table input)."""
    try:
        payload      = request.get_json()
        rows         = payload.get('rows', [])
        model_choice = payload.get('model', 'ann')

        if not rows:
            return jsonify({'success': False, 'error': 'No rows provided'}), 400

        df_raw      = pd.DataFrame(rows).rename(columns=MANUAL_KEY_MAP)
        df_features = prepare_batch_dataframe(df_raw)
        df_input    = df_features[FEATURE_COLUMNS].copy()
        results     = predict_zones(df_input, model_choice)

        output_cols = FEATURE_COLUMNS + [c for c in OPTIONAL_BATCH_COLUMNS if c in df_features.columns]
        df_output = df_features[output_cols].copy()
        df_output['Zone Red (m)']    = np.round(results[:, 0], 2)
        df_output['Zone orange (m)'] = np.round(results[:, 1], 2)
        df_output['Zone yellow (m)'] = np.round(results[:, 2], 2)

        inv_map = {v: k for k, v in STABILITY_MAP.items()}
        df_output['Stability'] = df_output['Stability'].map(inv_map).fillna(df_output['Stability'])
        df_output = df_output.astype(object).where(pd.notna(df_output), None)

        records = df_output.to_dict(orient='records')
        return jsonify({'success': True, 'total_rows': len(records), 'data': records})

    except ValueError as ve:
        return jsonify({'success': False, 'error': str(ve)}), 400
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/download-kml', methods=['POST'])
def download_kml():
    """Generate and download a KML file for given zone radii."""
    try:
        data = request.get_json()
        radii = [
            float(data['red']),
            float(data['orange']),
            float(data['yellow']),
        ]
        lat = float(data.get('lat', -6.134392))
        lon = float(data.get('lon', 106.897561))
        wind_dir = float(data.get('wind_dir', 90.0))
        stability = data.get('stability', 'D')
        pool_radius = data.get('pool_radius')

        if pool_radius is not None:
            pool_radius = float(pool_radius)
        elif all(k in data for k in ('rate_in', 't_eff', 'thickness')):
            pool_radius = calculate_spill_pool_radius(
                data['rate_in'],
                data['t_eff'],
                data['thickness']
            )

        kml_bytes = generate_kml_bytes(radii, lat, lon, wind_dir, stability, pool_radius)

        timestamp = datetime.now().strftime('%Y%m%d_%H%M%S')

        return send_file(
            io.BytesIO(kml_bytes),
            mimetype='application/vnd.google-earth.kml+xml',
            as_attachment=True,
            download_name=f'hazard_zones_{timestamp}.kml'
        )

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 400


@app.route('/download-excel', methods=['POST'])
def download_excel():
    """Download full batch prediction results as Excel."""
    try:
        data = request.get_json()
        records = data.get('data', [])
        model_name = data.get('model', 'ANN')

        if not records:
            return jsonify({'success': False, 'error': 'No data to export'}), 400

        df = pd.DataFrame(records)

        output = io.BytesIO()
        with pd.ExcelWriter(output, engine='openpyxl') as writer:
            df.to_excel(writer, index=False, sheet_name=f'Predictions ({model_name.upper()})')
        output.seek(0)

        return send_file(
            output,
            mimetype='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            as_attachment=True,
            download_name=f'hazard_zones_batch_{model_name}.xlsx'
        )

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 400


@app.route('/download-batch-kml', methods=['POST'])
def download_batch_kml():
    """Download all batch rows as one KML document."""
    try:
        data = request.get_json()
        records = data.get('data', [])
        if not records:
            return jsonify({'success': False, 'error': 'No batch data to export'}), 400

        kml_bytes = generate_batch_kml_bytes(records)
        timestamp = datetime.now().strftime('%Y%m%d_%H%M%S')

        return send_file(
            io.BytesIO(kml_bytes),
            mimetype='application/vnd.google-earth.kml+xml',
            as_attachment=True,
            download_name=f'hazard_zones_batch_{timestamp}.kml'
        )

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 400


# ── Feedback CSV ─────────────────────────────────────────────────────────────
import csv

FEEDBACK_CSV = os.path.join(os.path.dirname(__file__), 'feedback.csv')

# Create CSV with headers if it doesn't exist
if not os.path.exists(FEEDBACK_CSV):
    with open(FEEDBACK_CSV, 'w', newline='', encoding='utf-8') as f:
        writer = csv.writer(f)
        writer.writerow(['Timestamp', 'Name', 'Email', 'Category', 'Message'])


@app.route('/model-params', methods=['GET'])
def model_params():
    """Return regression model coefficients in three representations:
    - Original (meter) scale
    - X-standardized (model's raw coef_)
    - Fase3 style: both X and Y standardized (small values as in the notebook)
    """
    try:
        scaler_x = preprocessor_rf_reg.transformers_[0][1]
        mu_x     = scaler_x.mean_
        sig_x    = scaler_x.scale_

        scaler_y = scaler_y_ann
        mu_y     = scaler_y.mean_
        sig_y    = scaler_y.scale_

        coef      = reg_model.coef_       # (3, 6)  — X-std, Y in meters
        intercept = reg_model.intercept_  # (3,)

        # 1. Original scale (meters)
        coef_orig      = (coef / sig_x).tolist()
        intercept_orig = (intercept - np.sum(coef / sig_x * mu_x, axis=1)).tolist()

        # 2. X-standardized only (model raw coef_)
        coef_xstd     = coef.tolist()
        intercept_xstd = intercept.tolist()

        # 3. Fase3 style — both X and Y standardized (Y_std = coef_fase3 @ X_std)
        #    coef_fase3  = coef / sig_y[:, None]
        #    intercept_fase3 = (intercept - mu_y) / sig_y
        coef_fase3      = (coef / sig_y[:, np.newaxis]).tolist()
        intercept_fase3 = ((intercept - mu_y) / sig_y).tolist()

        return jsonify({
            'success':   True,
            'features':  FEATURE_COLUMNS,
            'targets':   ZONE_COLUMNS,
            'coef_original':         coef_orig,
            'intercept_original':    intercept_orig,
            'coef_xstd':             coef_xstd,
            'intercept_xstd':        intercept_xstd,
            'coef_fase3':            coef_fase3,
            'intercept_fase3':       intercept_fase3,
            'scaler_x_mean':  mu_x.tolist(),
            'scaler_x_scale': sig_x.tolist(),
            'scaler_y_mean':  mu_y.tolist(),
            'scaler_y_scale': sig_y.tolist(),
        })
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/feedback', methods=['POST'])
def feedback():
    """Append user feedback to feedback.csv."""
    try:
        data = request.get_json()
        name    = data.get('name', '').strip()
        email   = data.get('email', '').strip()
        fb_type = data.get('type', 'other')
        message = data.get('message', '').strip()

        if not name or not email or not message:
            return jsonify({'success': False, 'error': 'All fields are required'}), 400

        timestamp = datetime.now().strftime('%Y-%m-%d %H:%M:%S')

        with open(FEEDBACK_CSV, 'a', newline='', encoding='utf-8') as f:
            writer = csv.writer(f)
            writer.writerow([timestamp, name, email, fb_type, message])

        print(f"[FEEDBACK] New feedback from {name} ({fb_type}): {message[:60]}...")

        return jsonify({'success': True, 'message': 'Feedback saved successfully'})

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


# ── Entry Point ──────────────────────────────────────────────────────────────
if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    debug = os.environ.get('FLASK_DEBUG', '0') == '1'
    app.run(debug=debug, host='0.0.0.0', port=port)
