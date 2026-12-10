package app.photoplus.backup;

import com.getcapacitor.JSObject;

/** État de la sauvegarde en cours, lu par l'interface (même processus). */
public class Status {

    public static volatile boolean running = false;
    public static volatile String phase = "idle"; // idle | scanning | uploading | waiting-wifi | no-permission | done | error
    public static volatile String current = "";
    public static volatile double fileProgress = 0;
    public static volatile int total = 0;
    public static volatile int done = 0;
    public static volatile int sentThisRun = 0;
    public static volatile int skippedThisRun = 0;
    public static volatile int failedThisRun = 0;
    public static volatile long bytesThisRun = 0;
    public static volatile boolean stopRequested = false;

    public static JSObject toJS(Store store) {
        JSObject o = new JSObject();
        o.put("running", running);
        o.put("phase", phase);
        o.put("current", current);
        o.put("fileProgress", fileProgress);
        o.put("total", total);
        o.put("done", done);
        o.put("pending", Math.max(0, total - done));
        o.put("sent", sentThisRun);
        o.put("skipped", skippedThisRun);
        o.put("failed", failedThisRun);
        o.put("bytes", bytesThisRun);
        o.put("lastRun", store.lastRun());
        o.put("lastError", store.lastError());
        return o;
    }
}
