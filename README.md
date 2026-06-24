---
title: Hazard Zone Prediction Dashboard
colorFrom: red
colorTo: yellow
sdk: docker
app_port: 7860
pinned: false
license: mit
short_description: Fuel vapor dispersion hazard zone prediction with ANN, Random Forest, and Regression models
---

# Hazard Zone Prediction Dashboard

Dashboard web untuk memprediksi radius zona bahaya dispersi uap bahan bakar. Aplikasi ini dibuat untuk Tugas Akhir M Zaki Ramdhan, Universitas Pertamina, 2026.

## Model

Aplikasi menyediakan tiga pilihan model:

- ANN, menggunakan TensorFlow/Keras
- Random Forest, menggunakan scikit-learn
- Multivariate Regression, menggunakan scikit-learn

Model dan preprocessor tersimpan di folder `models/`.

## Fitur Utama

- Single prediction dengan visualisasi peta interaktif berbasis Leaflet
- Bentuk plume ALOHA-style dengan area sumber tumpahan seragam
- Export KML untuk Google Earth
- Batch processing melalui input manual atau upload CSV/XLSX
- Batch summary untuk melihat skenario paling berisiko
- Export Excel untuk hasil batch
- Export KML per row atau seluruh batch
- Feedback form

## Input Model

Kolom wajib untuk single dan batch prediction:

| Kolom | Keterangan |
| --- | --- |
| `Wind (m/s)` | Kecepatan angin |
| `Temp (C)` | Temperatur lingkungan |
| `Stability` | Kelas stabilitas Pasquill-Gifford, A sampai F |
| `Rate In (kL/jam)` | Laju tumpahan masuk |
| `T_eff (menit)` | Durasi efektif kejadian |
| `Thickness (mm)` | Ketebalan genangan |

Kolom opsional untuk batch map preview dan KML:

| Kolom | Keterangan |
| --- | --- |
| `Latitude` | Latitude titik sumber |
| `Longitude` | Longitude titik sumber |
| `Wind Direction` | Arah datangnya angin dalam derajat |

Jika kolom opsional tidak tersedia, aplikasi memakai koordinat dan arah angin global dari kontrol batch.

## Konsep Plume dan KML

Radius zona bahaya diprediksi oleh model. Lebar area awal plume dihitung dari estimasi area genangan:

```text
V_spill = Rate In x T_eff
A = V_spill / h
r_pool = sqrt(A / pi)
```

Dengan konversi:

- `Rate In (kL/jam)` dianggap setara dengan `m3/jam`
- `T_eff (menit)` dikonversi ke jam
- `Thickness (mm)` dikonversi ke meter

Nilai `r_pool` dipakai sebagai radius sumber tumpahan yang sama untuk zona merah, oranye, dan kuning. Perbedaan antar zona ada pada panjang proyeksi downwind, bukan lebar awalnya.

## Menjalankan Secara Lokal

Disarankan memakai Python 3.11 karena versi dependency proyek dikunci untuk environment tersebut.

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
python app.py
```

Buka aplikasi di:

```text
http://127.0.0.1:5000
```

## Menjalankan dengan Docker

Docker dipakai untuk memastikan aplikasi berjalan di environment yang sama dengan deployment.

```powershell
docker build -t hazard-zone-dashboard .
docker run -p 7860:7860 hazard-zone-dashboard
```

Buka aplikasi di:

```text
http://127.0.0.1:7860
```

## Format Batch Upload

Gunakan tombol `Download Template` di halaman Batch Processing untuk mendapatkan file contoh. File upload dapat berupa CSV, XLSX, atau XLS.

Contoh kolom minimal:

```text
Wind (m/s), Temp (C), Stability, Rate In (kL/jam), T_eff (menit), Thickness (mm)
```

Contoh kolom lengkap:

```text
Wind (m/s), Temp (C), Stability, Rate In (kL/jam), T_eff (menit), Thickness (mm), Latitude, Longitude, Wind Direction
```

## Struktur Proyek

```text
dashboard_app/
  app.py
  requirements.txt
  Dockerfile
  README.md
  models/
    ann_model.h5
    preprocessor_X_ann.pkl
    scaler_Y_ann.pkl
    random_forest_model.pkl
    model_regresi_multivariat.pkl
    preprocessor_fase1.pkl
  static/
    css/style.css
    js/main.js
    img/logo-pertamina.png
  templates/
    index.html
```

## Troubleshooting

Jika install dependency gagal di Windows dan log menunjukkan Python 3.13, gunakan Python 3.11.

Jika KML di Google Earth terlihat seperti file lama, hapus layer lama dari `Map contents`, download ulang KML, lalu buka file terbaru.

Jika browser masih menampilkan tampilan lama setelah perubahan kode, lakukan hard refresh dengan `Ctrl + F5`.
