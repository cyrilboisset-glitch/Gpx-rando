package fr.randocalme.app;

import android.Manifest;
import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.app.NotificationManager;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.PowerManager;
import android.provider.Settings;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;

import java.io.File;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import org.json.JSONObject;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Coquille native : charge l'appli web embarquée (assets) dans une WebView et expose
 * à JavaScript la position, l'enregistrement dans Téléchargements et le partage de GPX.
 */
public class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final int REQ_LOCATION = 42;
    private static final int REQ_FILE = 43;
    private static final int REQ_NOTIF = 44;

    private WebView web;
    private GeolocationPermissions.Callback pendingGeoCb;
    private String pendingGeoOrigin;
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .setDomain(HOST)
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#DFE7DF"));
        web.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setGeolocationEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);

        web.addJavascriptInterface(new Bridge(), "AndroidBridge");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
                return loader.shouldInterceptRequest(req.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (HOST.equals(u.getHost())) return false;
                // Liens externes (attributions des cartes…) : navigateur du téléphone.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, u));
                } catch (Exception ignored) { }
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            /** Sélecteur de fichiers (import d'un GPX) : sans lui, un <input type=file> ne fait rien dans une WebView. */
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(Intent.createChooser(pick, "Choisir des fichiers GPX"), REQ_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    cb.onReceiveValue(null);
                    return false;
                }
                return true;
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback cb) {
                if (hasLocationPermission()) {
                    cb.invoke(origin, true, false);
                } else {
                    pendingGeoCb = cb;
                    pendingGeoOrigin = origin;
                    requestPermissions(new String[]{
                            Manifest.permission.ACCESS_FINE_LOCATION,
                            Manifest.permission.ACCESS_COARSE_LOCATION}, REQ_LOCATION);
                }
            }
        });

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
        } else {
            web.loadUrl("https://" + HOST + "/assets/index.html");
        }
    }

    private boolean hasLocationPermission() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        if (code == REQ_NOTIF) askBatteryOnce(); // la notification d'abord, puis la dispense d'économie d'énergie
        if (code == REQ_LOCATION && pendingGeoCb != null) {
            pendingGeoCb.invoke(pendingGeoOrigin, hasLocationPermission(), false);
            pendingGeoCb = null;
            pendingGeoOrigin = null;
        }
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code == REQ_FILE && fileCallback != null) {
            fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            fileCallback = null;
        }
    }

    // ---------------------------------------------------------------- Mise à jour de l'appli
    private File updateFile() {
        File dir = new File(getCacheDir(), "shared");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return new File(dir, "update.apk");
    }

    /** Envoie un événement (progression, erreur…) à la page : window.__rcUpdate({state, …}). */
    private void emitUpdate(final JSONObject o) {
        runOnUiThread(() -> web.evaluateJavascript("window.__rcUpdate && window.__rcUpdate(" + o + ")", null));
    }

    private void emitUpdate(String state, String msg, int pct) {
        try {
            JSONObject o = new JSONObject().put("state", state).put("pct", pct);
            if (msg != null) o.put("msg", msg);
            emitUpdate(o);
        } catch (Exception ignored) { }
    }

    /** Lance l'installation de l'APK téléchargé (après autorisation « sources inconnues » si besoin). */
    private void installDownloaded() {
        File apk = updateFile();
        if (!apk.exists()) {
            emitUpdate("error", "Fichier de mise à jour introuvable : relance le téléchargement.", 0);
            return;
        }
        if (!getPackageManager().canRequestPackageInstalls()) {
            emitUpdate("permission", null, 100);
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())));
            } catch (Exception ignored) { }
            return;
        }
        try {
            Uri uri = FileProvider.getUriForFile(this, "fr.randocalme.app.files", apk);
            Intent i = new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
            emitUpdate("installing", null, 100);
        } catch (Exception e) {
            emitUpdate("error", "Installation impossible : " + e.getMessage(), 0);
        }
    }

    /** Quand l'appli passe en arrière-plan, on garde les minuteries JavaScript actives (la recherche continue). */
    @Override
    protected void onStop() {
        super.onStop();
        if (web != null) web.resumeTimers();
    }

    @Override
    protected void onDestroy() {
        stopService(new Intent(this, SearchService.class));
        super.onDestroy();
    }

    /** Autorisation d'afficher les notifications (Android 13+), demandée une seule fois. */
    private void askNotificationsOnce() {
        SharedPreferences p = getSharedPreferences("rc", MODE_PRIVATE);
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
                || p.getBoolean("notifAsked", false)) {
            askBatteryOnce();
            return;
        }
        p.edit().putBoolean("notifAsked", true).apply();
        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIF);
    }

    /** Dispense d'économie d'énergie (sinon Xiaomi coupe la recherche écran éteint), demandée une seule fois. */
    private void askBatteryOnce() {
        SharedPreferences p = getSharedPreferences("rc", MODE_PRIVATE);
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm.isIgnoringBatteryOptimizations(getPackageName()) || p.getBoolean("batAsked", false)) return;
        p.edit().putBoolean("batAsked", true).apply();
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName())));
        } catch (Exception ignored) { }
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    private void toast(final String msg) {
        runOnUiThread(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_LONG).show());
    }

    private static String safeName(String name) {
        String n = name == null ? "trace.gpx" : name.replaceAll("[^A-Za-z0-9._-]", "_");
        return n.endsWith(".gpx") ? n : n + ".gpx";
    }

    /** Méthodes appelables depuis JavaScript (window.AndroidBridge). */
    private class Bridge {
        /** Garde l'écran allumé pendant la navigation. */
        @JavascriptInterface
        public void keepScreenOn(final boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        /** Démarre le service de recherche en arrière-plan (notification permanente + anti-veille). */
        @JavascriptInterface
        public void bgStart(final String text) {
            runOnUiThread(() -> {
                askNotificationsOnce();
                Intent i = new Intent(MainActivity.this, SearchService.class).putExtra(SearchService.EXTRA_TEXT, text);
                try {
                    startForegroundService(i);
                } catch (Exception ignored) { }
            });
        }

        /** Met à jour le texte de la notification de recherche. */
        @JavascriptInterface
        public void bgUpdate(final String text) {
            if (!SearchService.running) return;
            runOnUiThread(() -> {
                try {
                    startForegroundService(new Intent(MainActivity.this, SearchService.class)
                            .putExtra(SearchService.EXTRA_TEXT, text));
                } catch (Exception ignored) { }
            });
        }

        @JavascriptInterface
        public void bgStop() {
            runOnUiThread(() -> stopService(new Intent(MainActivity.this, SearchService.class)));
        }

        /** Notification ponctuelle (itinéraire trouvé, recherche terminée). */
        @JavascriptInterface
        public void bgNotify(final String title, final String text) {
            runOnUiThread(() -> {
                try {
                    SearchService.ensureChannels(MainActivity.this);
                    ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).notify(SearchService.ID_DONE,
                            SearchService.build(MainActivity.this, SearchService.CH_DONE, title, text, false));
                } catch (Exception ignored) { }
            });
        }

        @JavascriptInterface
        public int appVersionCode() {
            try {
                return (int) getPackageManager().getPackageInfo(getPackageName(), 0).getLongVersionCode();
            } catch (Exception e) {
                return 0;
            }
        }

        @JavascriptInterface
        public String appVersionName() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "";
            }
        }

        /** Télécharge l'APK de mise à jour (hôtes GitHub uniquement), vérifie son SHA-256, puis lance l'installation. */
        @JavascriptInterface
        public void downloadUpdate(final String url, final String sha256) {
            if (url == null || !(url.startsWith("https://raw.githubusercontent.com/") || url.startsWith("https://github.com/"))) {
                emitUpdate("error", "Adresse de mise à jour non autorisée.", 0);
                return;
            }
            new Thread(() -> {
                File out = updateFile();
                try {
                    HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                    c.setConnectTimeout(15000);
                    c.setReadTimeout(30000);
                    if (c.getResponseCode() != 200) throw new Exception("serveur : code " + c.getResponseCode());
                    int len = c.getContentLength();
                    MessageDigest md = MessageDigest.getInstance("SHA-256");
                    try (InputStream in = c.getInputStream(); FileOutputStream fo = new FileOutputStream(out)) {
                        byte[] buf = new byte[16384];
                        int n;
                        long tot = 0;
                        int last = -1;
                        while ((n = in.read(buf)) > 0) {
                            fo.write(buf, 0, n);
                            md.update(buf, 0, n);
                            tot += n;
                            int pct = len > 0 ? (int) (tot * 100 / len) : 0;
                            if (pct != last) {
                                last = pct;
                                emitUpdate("progress", null, pct);
                            }
                        }
                    }
                    StringBuilder hex = new StringBuilder();
                    for (byte b : md.digest()) hex.append(String.format("%02x", b));
                    if (sha256 != null && !sha256.isEmpty() && !hex.toString().equalsIgnoreCase(sha256)) {
                        //noinspection ResultOfMethodCallIgnored
                        out.delete();
                        throw new Exception("fichier corrompu (empreinte différente)");
                    }
                    runOnUiThread(MainActivity.this::installDownloaded);
                } catch (Exception e) {
                    //noinspection ResultOfMethodCallIgnored
                    out.delete();
                    emitUpdate("error", "Téléchargement impossible : " + e.getMessage(), 0);
                }
            }).start();
        }

        /** Relance l'installation de l'APK déjà téléchargé (après l'autorisation « sources inconnues »). */
        @JavascriptInterface
        public void installUpdate() {
            runOnUiThread(MainActivity.this::installDownloaded);
        }

        /** Enregistre le GPX dans le dossier Téléchargements. */
        @JavascriptInterface
        public boolean saveGpx(String filename, String content) {
            try {
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.DISPLAY_NAME, safeName(filename));
                v.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
                v.put(MediaStore.Downloads.RELATIVE_PATH, "Download");
                Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (uri == null) throw new IllegalStateException("insertion impossible");
                try (OutputStream os = getContentResolver().openOutputStream(uri)) {
                    os.write(content.getBytes(StandardCharsets.UTF_8));
                }
                toast("Enregistré dans Téléchargements : " + safeName(filename));
                return true;
            } catch (Exception e) {
                toast("Échec de l'enregistrement : " + e.getMessage());
                return false;
            }
        }

        /** Ouvre la feuille de partage Android avec le fichier GPX. */
        @JavascriptInterface
        public boolean shareGpx(String filename, String content, String title) {
            try {
                File dir = new File(getCacheDir(), "shared");
                if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("dossier");
                File f = new File(dir, safeName(filename));
                try (FileOutputStream fos = new FileOutputStream(f)) {
                    fos.write(content.getBytes(StandardCharsets.UTF_8));
                }
                Uri uri = FileProvider.getUriForFile(MainActivity.this, "fr.randocalme.app.files", f);
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("application/gpx+xml");
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.putExtra(Intent.EXTRA_SUBJECT, title);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                final Intent chooser = Intent.createChooser(send, "Partager la trace GPX");
                runOnUiThread(() -> startActivity(chooser));
                return true;
            } catch (Exception e) {
                toast("Échec du partage : " + e.getMessage());
                return false;
            }
        }
    }
}
