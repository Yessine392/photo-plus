package app.photoplus.backup;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.provider.MediaStore;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.ForegroundInfo;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.util.concurrent.TimeUnit;

/**
 * Tâche de fond Android (WorkManager) :
 *  - « photoplus-new » : se déclenche quand une nouvelle photo ou vidéo apparaît dans la pellicule ;
 *  - « photoplus-periodic » : passe de rattrapage toutes les heures ;
 *  - « photoplus-now » : bouton « Sauvegarder maintenant » (avec notification de progression).
 * Les contraintes (Wi-Fi seulement, batterie pas faible) sont gérées par Android.
 */
public class BackupWorker extends Worker {

    static final String CHANNEL = "photoplus-backup";
    static final int NOTIF_ID = 4242;

    public BackupWorker(@NonNull Context ctx, @NonNull WorkerParameters params) {
        super(ctx, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context ctx = getApplicationContext();
        Store store = new Store(ctx);
        boolean manual = getInputData().getBoolean("manual", false);
        long budget = 8 * 60 * 1000L; // une tâche de fond normale dispose d'environ 10 minutes
        if (manual) {
            try {
                setForegroundAsync(foregroundInfo(ctx, "Sauvegarde de tes photos…")).get();
                budget = 6 * 3600 * 1000L;
            } catch (Exception ignored) {
                // pas de service au premier plan possible (appli en arrière-plan) : on fait ce qu'on peut en 8 minutes
            }
        }
        boolean finished;
        java.util.concurrent.ScheduledExecutorService ticker = null;
        if (budget > 8 * 60 * 1000L) {
            // notification : « 1 234 / 8 423 · 3,2 Mo/s »
            ticker = java.util.concurrent.Executors.newSingleThreadScheduledExecutor();
            final long[] prev = { 0, System.currentTimeMillis() };
            ticker.scheduleWithFixedDelay(() -> {
                try {
                    long now = System.currentTimeMillis();
                    long bytes = Status.bytesThisRun.get();
                    double mbs = (bytes - prev[0]) / 1e6 / Math.max(0.5, (now - prev[1]) / 1000.0);
                    prev[0] = bytes;
                    prev[1] = now;
                    String txt = String.format(java.util.Locale.FRANCE, "%,d sur %,d sauvegardées · %.1f Mo/s", Status.done.get(), Status.total, mbs);
                    setForegroundAsync(foregroundInfo(ctx, txt, Status.done.get(), Status.total));
                } catch (Exception ignored) {}
            }, 4, 4, java.util.concurrent.TimeUnit.SECONDS);
        }
        try {
            finished = new BackupEngine(ctx).run(budget);
        } finally {
            if (ticker != null) ticker.shutdownNow();
            // toujours se réabonner aux nouvelles photos
            if (store.auto() && store.configured()) watchNewMedia(ctx, store);
        }
        if (!finished && store.configured() && !Status.stopRequested) {
            // reste du travail : on revient dès que les conditions le permettent
            if (manual) return Result.retry();
            enqueueContinue(ctx, store);
        }
        return Result.success();
    }

    static ForegroundInfo foregroundInfo(Context ctx, String text) {
        return foregroundInfo(ctx, text, 0, 0);
    }

    static ForegroundInfo foregroundInfo(Context ctx, String text, int done, int total) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm != null && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Sauvegarde des photos", NotificationManager.IMPORTANCE_LOW);
            nm.createNotificationChannel(ch);
        }
        android.app.Notification n = new NotificationCompat.Builder(ctx, CHANNEL)
            .setContentTitle("Photo +")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setOngoing(true)
            .setProgress(Math.max(0, total), Math.max(0, Math.min(done, total)), total <= 0)
            .setOnlyAlertOnce(true)
            .build();
        if (Build.VERSION.SDK_INT >= 29) return new ForegroundInfo(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        return new ForegroundInfo(NOTIF_ID, n);
    }

    static Constraints constraints(Store store) {
        return new Constraints.Builder()
            .setRequiredNetworkType(store.wifiOnly() ? NetworkType.UNMETERED : NetworkType.CONNECTED)
            .setRequiresBatteryNotLow(true)
            .build();
    }

    /** Applique les réglages : active ou coupe la sauvegarde automatique. */
    public static void schedule(Context ctx) {
        Store store = new Store(ctx);
        WorkManager wm = WorkManager.getInstance(ctx);
        if (!store.auto() || !store.configured()) {
            wm.cancelUniqueWork("photoplus-periodic");
            wm.cancelUniqueWork("photoplus-new");
            wm.cancelUniqueWork("photoplus-continue");
            return;
        }
        PeriodicWorkRequest periodic = new PeriodicWorkRequest.Builder(BackupWorker.class, 1, TimeUnit.HOURS)
            .setConstraints(constraints(store))
            .build();
        wm.enqueueUniquePeriodicWork("photoplus-periodic", ExistingPeriodicWorkPolicy.UPDATE, periodic);
        watchNewMedia(ctx, store);
    }

    static void watchNewMedia(Context ctx, Store store) {
        Constraints c = new Constraints.Builder()
            .setRequiredNetworkType(store.wifiOnly() ? NetworkType.UNMETERED : NetworkType.CONNECTED)
            .setRequiresBatteryNotLow(true)
            .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
            .addContentUriTrigger(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true)
            .setTriggerContentUpdateDelay(20, TimeUnit.SECONDS)
            .setTriggerContentMaxDelay(2, TimeUnit.MINUTES)
            .build();
        OneTimeWorkRequest req = new OneTimeWorkRequest.Builder(BackupWorker.class).setConstraints(c).build();
        WorkManager.getInstance(ctx).enqueueUniqueWork("photoplus-new", ExistingWorkPolicy.REPLACE, req);
    }

    static void enqueueContinue(Context ctx, Store store) {
        OneTimeWorkRequest req = new OneTimeWorkRequest.Builder(BackupWorker.class)
            .setConstraints(constraints(store))
            .setInitialDelay(30, TimeUnit.SECONDS)
            .build();
        WorkManager.getInstance(ctx).enqueueUniqueWork("photoplus-continue", ExistingWorkPolicy.KEEP, req);
    }

    /** « Sauvegarder maintenant » : démarre tout de suite (si le réseau le permet). */
    public static void runNow(Context ctx) {
        Store store = new Store(ctx);
        Status.stopRequested = false;
        OneTimeWorkRequest req = new OneTimeWorkRequest.Builder(BackupWorker.class)
            .setConstraints(new Constraints.Builder()
                .setRequiredNetworkType(store.wifiOnly() ? NetworkType.UNMETERED : NetworkType.CONNECTED)
                .build())
            .setInputData(new androidx.work.Data.Builder().putBoolean("manual", true).build())
            .build();
        WorkManager.getInstance(ctx).enqueueUniqueWork("photoplus-now", ExistingWorkPolicy.KEEP, req);
    }

    public static void stop(Context ctx) {
        Status.stopRequested = true;
        WorkManager wm = WorkManager.getInstance(ctx);
        wm.cancelUniqueWork("photoplus-now");
        wm.cancelUniqueWork("photoplus-continue");
    }
}
