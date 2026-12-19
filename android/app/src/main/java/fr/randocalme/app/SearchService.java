package fr.randocalme.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * Service au premier plan : garde l'appli (et donc la recherche d'itinéraires qui tourne dans la WebView)
 * en vie quand l'écran s'éteint ou que l'on change d'appli. Une notification permanente indique l'avancement.
 */
public class SearchService extends Service {
    static final String CH_SEARCH = "recherche";
    static final String CH_DONE = "resultat";
    static final int ID_SEARCH = 1001;
    static final int ID_DONE = 1002;
    static final String EXTRA_TEXT = "text";
    // Au-delà, on libère tout (le service ne doit pas tourner indéfiniment si l'appli a planté).
    private static final long MAX_MS = 3L * 3600 * 1000 + 15 * 60 * 1000;

    static volatile boolean running = false;
    private PowerManager.WakeLock wl;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String text = intent != null ? intent.getStringExtra(EXTRA_TEXT) : null;
        if (text == null) text = "Recherche d’itinéraires en cours…";
        ensureChannels(this);
        Notification n = build(this, CH_SEARCH, "Rando Calme · recherche en cours", text, true);
        if (!running) {
            startForeground(ID_SEARCH, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            running = true;
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "randocalme:recherche");
            wl.acquire(MAX_MS);
        } else {
            ((NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE)).notify(ID_SEARCH, n);
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopSelf(); // appli fermée depuis les applis récentes : la WebView est détruite, la recherche aussi
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        running = false;
        if (wl != null && wl.isHeld()) wl.release();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    static void ensureChannels(Context c) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        NotificationChannel a = new NotificationChannel(CH_SEARCH, "Recherche en cours", NotificationManager.IMPORTANCE_LOW);
        a.setDescription("Avancement de la recherche d’itinéraires");
        nm.createNotificationChannel(a);
        NotificationChannel b = new NotificationChannel(CH_DONE, "Résultats", NotificationManager.IMPORTANCE_DEFAULT);
        b.setDescription("Itinéraire trouvé, recherche terminée");
        nm.createNotificationChannel(b);
    }

    static Notification build(Context c, String channel, String title, String text, boolean ongoing) {
        Intent open = c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
        PendingIntent pi = PendingIntent.getActivity(c, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder b = new Notification.Builder(c, channel)
                .setSmallIcon(android.R.drawable.ic_menu_search)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setContentIntent(pi)
                .setOnlyAlertOnce(true)
                .setOngoing(ongoing)
                .setAutoCancel(!ongoing);
        if (ongoing) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        return b.build();
    }
}
