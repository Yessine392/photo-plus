package app.photoplus.backup;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileReader;
import java.io.FileWriter;
import java.util.HashSet;
import java.util.Set;

/** Réglages et liste des éléments déjà sauvegardés (fichier texte : un identifiant par ligne). */
public class Store {

    public static final String DEFAULT_SERVER = "https://photo-plus-livid.vercel.app";
    private static final String PREFS = "photoplus_backup";

    private final Context ctx;
    private final SharedPreferences sp;

    public Store(Context ctx) {
        this.ctx = ctx.getApplicationContext();
        this.sp = this.ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public String server() {
        String s = sp.getString("server", DEFAULT_SERVER);
        return s.endsWith("/") ? s.substring(0, s.length() - 1) : s;
    }

    public String key() { return sp.getString("key", ""); }
    public boolean configured() { return !key().isEmpty(); }
    public boolean auto() { return sp.getBoolean("auto", true); }
    public boolean wifiOnly() { return sp.getBoolean("wifiOnly", true); }
    public boolean videos() { return sp.getBoolean("videos", true); }
    public boolean cameraOnly() { return sp.getBoolean("cameraOnly", true); }
    public long since() { return sp.getLong("since", 0); }
    public long lastRun() { return sp.getLong("lastRun", 0); }
    public String lastError() { return sp.getString("lastError", ""); }
    public int failedCount() { return sp.getInt("failed", 0); }

    public SharedPreferences.Editor edit() { return sp.edit(); }

    // --- éléments déjà envoyés -------------------------------------------------------
    private File doneFile() { return new File(ctx.getFilesDir(), "photoplus-done.txt"); }

    public synchronized Set<String> done() {
        Set<String> out = new HashSet<>();
        File f = doneFile();
        if (!f.exists()) return out;
        try (BufferedReader r = new BufferedReader(new FileReader(f))) {
            String line;
            while ((line = r.readLine()) != null) {
                int tab = line.indexOf('\t');
                out.add(tab > 0 ? line.substring(0, tab) : line);
            }
        } catch (Exception ignored) {}
        return out;
    }

    public synchronized void markDone(String id, String base) {
        try (FileWriter w = new FileWriter(doneFile(), true)) {
            w.write(id + "\t" + (base == null ? "" : base) + "\n");
        } catch (Exception ignored) {}
    }

    // --- envois en morceaux en cours (reprise après coupure) ---------------------------
    private File mpFile(String id) {
        File d = new File(ctx.getFilesDir(), "photoplus-multipart");
        //noinspection ResultOfMethodCallIgnored
        d.mkdirs();
        return new File(d, id.replaceAll("[^A-Za-z0-9_-]", "_") + ".json");
    }

    public org.json.JSONObject multipartState(String id) {
        File f = mpFile(id);
        if (!f.exists()) return null;
        // le stockage garde un envoi inachevé environ 7 jours
        if (System.currentTimeMillis() - f.lastModified() > 6L * 86400000L) { f.delete(); return null; }
        try (BufferedReader r = new BufferedReader(new FileReader(f))) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            return new org.json.JSONObject(sb.toString());
        } catch (Exception e) {
            return null;
        }
    }

    public void saveMultipart(String id, org.json.JSONObject st) {
        try (FileWriter w = new FileWriter(mpFile(id), false)) {
            w.write(st.toString());
        } catch (Exception ignored) {}
    }

    public void clearMultipart(String id) {
        //noinspection ResultOfMethodCallIgnored
        mpFile(id).delete();
    }

    public synchronized void resetDone() {
        //noinspection ResultOfMethodCallIgnored
        doneFile().delete();
        sp.edit().putInt("failed", 0).putString("lastError", "").apply();
    }
}
