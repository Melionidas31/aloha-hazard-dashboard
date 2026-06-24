# Hazard Zone Prediction Dashboard

Aplikasi web berbasis **Flask** untuk memprediksi radius zona bahaya penyebaran uap bahan bakar (fuel vapor dispersion) menggunakan model Machine Learning, lalu memvisualisasikannya di peta interaktif.

> **Tugas Akhir** — M Zaki Ramdhan, Universitas Pertamina, 2026

---

## Struktur Aplikasi

```
dashboard_app/
├── app.py                  # Backend Flask (inti aplikasi)
├── requirements.txt        # Daftar dependency Python
├── Dockerfile              # Konfigurasi Docker untuk deployment
├── models/                 # Model ML & preprocessor terlatih
│   ├── ann_model.h5
│   ├── random_forest_model.pkl
│   ├── model_regresi_multivariat.pkl
│   ├── preprocessor_X_ann.pkl
│   ├── preprocessor_fase1.pkl
│   └── scaler_Y_ann.pkl
├── static/
│   ├── css/style.css       # Styling (tema light/dark)
│   └── js/main.js          # Logika frontend
└── templates/
    └── index.html          # Halaman utama (Single Page App)
```

---

## Cara Kerja Aplikasi

Ketika bahan bakar tumpah, uapnya tersebar oleh angin dan membentuk tiga zona bahaya:

| Zona | Warna | Makna |
|------|-------|-------|
| Zone Red | 🔴 Merah | **Danger** — evakuasi wajib |
| Zone Orange | 🟠 Oranye | **Warning** — batasi akses |
| Zone Yellow | 🟡 Kuning | **Caution** — area pengamatan |

Setiap zona dinyatakan sebagai **radius dalam meter** ke arah hilir angin. Aplikasi memprediksi ketiga radius ini dari parameter input, lalu menggambar bentuk plume di peta.

---

## Model Machine Learning

Terdapat **3 model** yang bisa dipilih pengguna, semua memetakan **6 fitur input → 3 radius zona output**:

| Model | File | Framework |
|-------|------|-----------|
| **ANN** *(default)* | `ann_model.h5` | TensorFlow/Keras |
| **Random Forest** | `random_forest_model.pkl` | scikit-learn |
| **Regresi Multivariat** | `model_regresi_multivariat.pkl` | scikit-learn |

---

## Parameter Input & Output

### Input (wajib)

| Parameter | Satuan | Keterangan |
|-----------|--------|------------|
| `Wind` | m/s | Kecepatan angin |
| `Temp` | °C | Temperatur lingkungan |
| `Stability` | A–F | Kelas stabilitas Pasquill–Gifford |
| `Rate In` | kL/jam | Laju tumpahan |
| `T_eff` | menit | Durasi efektif kejadian |
| `Thickness` | mm | Ketebalan genangan |

> Kelas stabilitas: **A** = sangat tidak stabil (plume melebar), **F** = stabil (plume sempit & panjang)

### Input (opsional, untuk peta & KML)

| Parameter | Default |
|-----------|---------|
| `Latitude` / `Longitude` | Koordinat Jakarta (-6.13, 106.89) |
| `Wind Direction` | 270° (angin dari Barat) |

### Output

| Output | Satuan |
|--------|--------|
| `Zone Red` | meter |
| `Zone Orange` | meter |
| `Zone Yellow` | meter |

---

## Fitur-Fitur Aplikasi

### 1. Single Prediction
Masukkan parameter satu skenario → klik **Run Prediction** → hasil muncul sebagai kartu dan **plume di peta interaktif**.

### 2. Batch Processing — Input Manual
Isi beberapa baris di tabel langsung di browser → **Generate Prediksi** → lihat semua hasil sekaligus beserta ringkasan (max/avg zona, skenario paling berisiko).

### 3. Batch Processing — Upload File
Upload file **CSV atau XLSX** berisi banyak skenario → diproses sekaligus. Nama kolom bersifat fleksibel (toleran terhadap variasi penulisan).

### 4. Visualisasi Peta Interaktif
- Plume digambar berbentuk **kapsul (ALOHA-style)** mengikuti arah angin
- 4 pilihan basemap: Street, Satellite, Dark, Light
- Panah arah angin dan pin titik tumpahan
- Klik baris batch → preview plume di peta

### 5. Ekspor Data

| Format | Fungsi |
|--------|--------|
| **KML** | Dibuka di Google Earth, menampilkan plume 3 zona |
| **Excel (.xlsx)** | Semua hasil batch + input parameter |
| **Template Excel** | Contoh format file upload |

### 6. Form Feedback
Pengguna dapat mengirim feedback → disimpan otomatis ke `feedback.csv` di server.

### 7. Tema Light/Dark
Toggle tema, tersimpan di `localStorage` browser.

---

## API Endpoint (Backend)

| Method | Endpoint | Fungsi |
|--------|----------|--------|
| `GET` | `/` | Halaman utama |
| `POST` | `/predict` | Prediksi satu skenario |
| `POST` | `/upload` | Batch dari file CSV/XLSX |
| `POST` | `/predict-batch-json` | Batch dari tabel manual |
| `GET` | `/download-template` | Download template Excel |
| `POST` | `/download-kml` | Download KML single |
| `POST` | `/download-batch-kml` | Download KML semua batch |
| `POST` | `/download-excel` | Download Excel hasil batch |
| `POST` | `/feedback` | Simpan feedback |

---

## Cara Menjalankan

```powershell
# 1. Masuk ke folder
cd "dashboard_app"

# 2. Buat virtual environment (opsional tapi disarankan)
python -m venv .venv
.\.venv\Scripts\Activate.ps1

# 3. Install dependency
pip install -r requirements.txt

# 4. Jalankan
python app.py
```

Buka browser: **http://localhost:5000**

---

## Deployment dengan Docker

```powershell
docker build -t hazard-zone-dashboard .
docker run -p 7860:7860 hazard-zone-dashboard
```

Buka browser: **http://localhost:7860**

---

## Teknologi yang Digunakan

| Komponen | Teknologi |
|----------|-----------|
| Backend | Python, Flask |
| ML / AI | TensorFlow/Keras (ANN), scikit-learn (RF & Regresi) |
| Peta | Leaflet.js |
| Frontend | Vanilla JS, CSS (tanpa framework) |
| Deployment | Docker + Gunicorn |

---

*Fuel Vapor Dispersion Prediction System · Universitas Pertamina · 2026*
