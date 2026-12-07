#!/data/data/com.termux/files/usr/bin/bash
# Build APK Aulys langsung di Termux (BELUM DIUJI; kalau gagal kirim log errornya).
# Cara pakai:  cd ke folder project ini, lalu:  bash build-termux.sh
set -e
cd "$(dirname "$0")"
ROOT="$(pwd)"

echo "== 1/6 Paket Termux =="
pkg update -y
pkg install -y openjdk-17 nodejs aapt2 unzip wget cmake ninja git

export JAVA_HOME="$PREFIX/lib/jvm/java-17-openjdk"
export ANDROID_HOME="$HOME/android-sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"

echo "== 2/6 Android SDK (platform + build-tools) =="
mkdir -p "$ANDROID_HOME/cmdline-tools"
if [ ! -d "$ANDROID_HOME/cmdline-tools/latest" ]; then
  wget -O /data/data/com.termux/files/usr/tmp/cmd.zip \
    https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
  unzip -q /data/data/com.termux/files/usr/tmp/cmd.zip -d "$ANDROID_HOME/cmdline-tools"
  mv "$ANDROID_HOME/cmdline-tools/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest"
fi
SDKM="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
yes | "$SDKM" --sdk_root="$ANDROID_HOME" --licenses >/dev/null 2>&1 || true
"$SDKM" --sdk_root="$ANDROID_HOME" "platforms;android-34" "build-tools;34.0.0"

echo "== 3/6 Siapkan project Capacitor =="
# bersihkan sisa percobaan sebelumnya (versi plugin yang salah)
npm uninstall capacitor-nodejs @hampoelz/capacitor-nodejs @anuradev/capacitor-background-mode --legacy-peer-deps >/dev/null 2>&1 || true
rm -rf android
npm install --legacy-peer-deps

# plugin Node.js untuk Android: nama 'capacitor-nodejs' di npm hanya berisi versi lama (0.0.1, Capacitor 3), jadi ambil yang benar
if npm view @hampoelz/capacitor-nodejs version >/dev/null 2>&1; then
  echo "Plugin Node: @hampoelz/capacitor-nodejs dari npm"
  npm install @hampoelz/capacitor-nodejs --legacy-peer-deps
else
  echo "Plugin Node: clone dari GitHub hampoelz/Capacitor-NodeJS"
  rm -rf plugins/capacitor-nodejs
  mkdir -p plugins
  git clone --depth 1 https://github.com/hampoelz/Capacitor-NodeJS plugins/capacitor-nodejs
  npm install ./plugins/capacitor-nodejs --legacy-peer-deps
fi
# plugin mode latar belakang: versi 6.0.0 untuk Capacitor 6 (versi 8.x butuh Capacitor 8)
npm install @anuradev/capacitor-background-mode@6.0.0 --legacy-peer-deps
echo "--- plugin terpasang ---"
npm ls --depth=0 || true
npx cap add android

echo "== 4/6 Ikon & splash (dilewati kalau gagal) =="
npm install @capacitor/assets --legacy-peer-deps || true
npx capacitor-assets generate --android --iconBackgroundColor '#000000' --iconBackgroundColorDark '#000000' \
  --splashBackgroundColor '#000000' --splashBackgroundColorDark '#000000' \
  || echo "!! Ikon/splash gagal dibuat (lihat error di atas). APK tetap dibuat dengan ikon bawaan."
npx cap sync android

echo "== 5/6 Pengaturan Gradle untuk Termux =="
sed -i 's/minSdkVersion = .*/minSdkVersion = 24/' android/variables.gradle
# Gradle 8.2.1 bawaan Capacitor 6 tidak bisa membaca jar Java 21 milik plugin Node -> naikkan ke 8.5
sed -i -E 's#gradle-[0-9.]+-(bin|all)\.zip#gradle-8.5-bin.zip#' android/gradle/wrapper/gradle-wrapper.properties
{
  echo "sdk.dir=$ANDROID_HOME"
  echo "cmake.dir=$PREFIX"
  [ -n "$NDK_DIR" ] && echo "ndk.dir=$NDK_DIR"
} > android/local.properties
grep -q aapt2FromMavenOverride android/gradle.properties 2>/dev/null || {
  echo "android.aapt2FromMavenOverride=$PREFIX/bin/aapt2" >> android/gradle.properties
  echo "org.gradle.jvmargs=-Xmx1g -XX:MaxMetaspaceSize=512m -XX:+UseSerialGC -Dfile.encoding=UTF-8 -Djava.io.tmpdir=$PREFIX/tmp" >> android/gradle.properties
  echo "org.gradle.daemon=false" >> android/gradle.properties
  echo "org.gradle.workers.max=1" >> android/gradle.properties
  echo "org.gradle.parallel=false" >> android/gradle.properties
}

echo "== 6/6 Build APK (bisa 20-40 menit, jangan tutup Termux) =="
cd android
chmod +x gradlew
termux-wake-lock 2>/dev/null || true
mkdir -p "$PREFIX/tmp"
./gradlew assembleDebug --no-daemon --max-workers=1

APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
if [ -f "$APK" ]; then
  mkdir -p /sdcard/Download 2>/dev/null || true
  cp "$APK" /sdcard/Download/Aulys.apk 2>/dev/null && echo "SELESAI: /sdcard/Download/Aulys.apk" || echo "SELESAI: $APK (jalankan termux-setup-storage lalu salin manual)"
else
  echo "APK tidak ditemukan, cek error di atas."
fi
