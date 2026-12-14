package app.photoplus.backup;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/** État de la sauvegarde en cours, lu par l'interface (même processus). Plusieurs envois en parallèle. */
public class Status {

    public static volatile boolean running = false;
    public static volatile String phase = "idle"; // idle | scanning | checking | uploading | waiting-wifi | offline | paused | no-permission | done | error
    public static volatile int total = 0;
    public static final AtomicInteger done = new AtomicInteger();
    public static final AtomicInteger sentThisRun = new AtomicInteger();
    public static final AtomicInteger skippedThisRun = new AtomicInteger();
    public static final AtomicInteger failedThisRun = new AtomicInteger();
    public static final AtomicLong bytesThisRun = new AtomicLong();
    /** octets encore à envoyer (taille des originaux pas encore sauvegardés) */
    public static final AtomicLong remainingBytes = new AtomicLong(-1);
    public static volatile int parallel = 0;
    public static volatile long startedAt = 0;
    public static volatile boolean stopRequested = false;
    /** envois en cours : nom → progression (0..1) */
    public static final Map<String, Double> active = new ConcurrentHashMap<>();

    public static void resetRun() {
        sentThisRun.set(0);
        skippedThisRun.set(0);
        failedThisRun.set(0);
        bytesThisRun.set(0);
        active.clear();
        startedAt = System.currentTimeMillis();
    }

    public static JSObject toJS(Store store) {
        JSObject o = new JSObject();
        o.put("running", running);
        o.put("phase", phase);
        JSArray act = new JSArray();
        String current = "";
        double prog = 0;
        for (Map.Entry<String, Double> e : active.entrySet()) {
            JSObject a = new JSObject();
            a.put("name", e.getKey());
            a.put("progress", e.getValue());
            act.put(a);
            if (current.isEmpty()) { current = e.getKey(); prog = e.getValue(); }
        }
        o.put("active", act);
        o.put("current", current);
        o.put("fileProgress", prog);
        o.put("total", total);
        o.put("done", done.get());
        o.put("pending", Math.max(0, total - done.get()));
        o.put("sent", sentThisRun.get());
        o.put("skipped", skippedThisRun.get());
        o.put("failed", failedThisRun.get());
        o.put("bytes", bytesThisRun.get());
        o.put("remainingBytes", remainingBytes.get());
        o.put("parallel", parallel);
        o.put("startedAt", startedAt);
        o.put("lastRun", store.lastRun());
        o.put("lastError", store.lastError());
        return o;
    }
}
