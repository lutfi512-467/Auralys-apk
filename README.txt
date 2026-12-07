CARA BUILD (tanpa komputer, cukup browser HP/PC)
1. Buat repo baru di GitHub (private juga boleh).
2. Upload SEMUA isi folder ini (termasuk folder .github dan www).
3. Buka tab Actions > "Build APK" > Run workflow.
4. Tunggu ±5-10 menit, lalu unduh "Aulys-apk" di bagian Artifacts, ekstrak, pasang app-debug.apk.

Ganti Aulys.html / server.js: timpa file di www/nodejs/ lalu push, build jalan lagi.

MODE LATAR BELAKANG
- Saat pertama dibuka, Android akan minta izin notifikasi: pilih Izinkan.
- Setelah itu muncul notifikasi "Aulys - Memutar musik"; selama notifikasi itu ada, musik & server tetap jalan walau layar mati.
- Kalau masih berhenti sendiri: Pengaturan > Aplikasi > Aulys > Baterai > Tanpa batasan.

IKON & SPLASH
- Ikon: not musik putih di latar hitam. Splash (layar pembuka): not musik putih di tengah, latar hitam.
- File ada di folder assets/: icon-only.png, icon-foreground.png, icon-background.png (1024x1024), splash.png dan splash-dark.png (2732x2732).
- Mau ganti gambar: timpa file-file itu dengan PNG berukuran sama (objek utama di tengah), push ke GitHub, lalu jalankan Build APK.

BUILD DI TERMUX (alternatif, belum diuji)
- Jalankan: termux-setup-storage   (sekali saja, izinkan akses)
- Lalu: bash build-termux.sh
- Hasil: /sdcard/Download/Aulys.apk
- Colokkan charger, biarkan Termux di layar depan, matikan penghemat baterai untuk Termux.
