package app.photoplus.backup;

import android.Manifest;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONObject;

/** Pont entre l'écran de l'appli (www/) et la sauvegarde native. Mêmes méthodes que la version iPhone. */
@CapacitorPlugin(
    name = "PhotoBackup",
    permissions = {
        @Permission(alias = "media", strings = { Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO, Manifest.permission.ACCESS_MEDIA_LOCATION }),
        @Permission(alias = "mediaLegacy", strings = { Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.ACCESS_MEDIA_LOCATION }),
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }),
    }
)
public class PhotoBackupPlugin extends Plugin {

    @Override
    public void load() {
        // relance la surveillance des nouvelles photos à chaque ouverture
        BackupWorker.schedule(getContext());
    }

    private JSObject config() {
        Store s = new Store(getContext());
        JSObject o = new JSObject();
        o.put("platform", "android");
        o.put("server", s.server());
        o.put("hasKey", s.configured());
        o.put("auto", s.auto());
        o.put("wifiOnly", s.wifiOnly());
        o.put("videos", s.videos());
        o.put("cameraOnly", s.cameraOnly());
        o.put("since", s.since());
        return o;
    }

    @PluginMethod
    public void getConfig(PluginCall call) { call.resolve(config()); }

    @PluginMethod
    public void getKey(PluginCall call) {
        JSObject o = new JSObject();
        o.put("key", new Store(getContext()).key());
        call.resolve(o);
    }

    @PluginMethod
    public void setConfig(PluginCall call) {
        Store s = new Store(getContext());
        android.content.SharedPreferences.Editor e = s.edit();
        JSObject d = call.getData();
        boolean filtersChanged = false;
        if (d.has("server")) e.putString("server", call.getString("server", Store.DEFAULT_SERVER));
        if (d.has("key")) e.putString("key", call.getString("key", ""));
        if (d.has("auto")) e.putBoolean("auto", Boolean.TRUE.equals(call.getBoolean("auto")));
        if (d.has("wifiOnly")) e.putBoolean("wifiOnly", Boolean.TRUE.equals(call.getBoolean("wifiOnly")));
        if (d.has("videos")) { e.putBoolean("videos", Boolean.TRUE.equals(call.getBoolean("videos"))); filtersChanged = true; }
        if (d.has("cameraOnly")) { e.putBoolean("cameraOnly", Boolean.TRUE.equals(call.getBoolean("cameraOnly"))); filtersChanged = true; }
        if (d.has("since")) { e.putLong("since", call.getLong("since", 0L)); filtersChanged = true; }
        e.commit();
        if (filtersChanged && !Status.running) { Status.total = 0; Status.done.set(0); }
        BackupWorker.schedule(getContext());
        call.resolve(config());
    }

    /** Vérifie le lien secret : il faut un accès complet (pas le lien consultation). */
    @PluginMethod
    public void testConnection(PluginCall call) {
        String server = call.getString("server", Store.DEFAULT_SERVER);
        String key = call.getString("key", "");
        new Thread(() -> {
            JSObject o = new JSObject();
            try {
                JSONObject body = new JSONObject().put("items", new org.json.JSONArray());
                Http.postJson(server.replaceAll("/+$", "") + "/api/upload", key, body);
                o.put("ok", true);
            } catch (Http.HttpError e) {
                o.put("ok", false);
                o.put("status", e.status);
                o.put("error", e.getMessage());
            } catch (Exception e) {
                o.put("ok", false);
                o.put("error", "Site injoignable : " + e.getMessage());
            }
            call.resolve(o);
        }).start();
    }

    private String permState() {
        if (BackupEngine.fullMediaPermission(getContext())) return "granted";
        if (BackupEngine.hasMediaPermission(getContext())) return "limited";
        return "prompt";
    }

    @PluginMethod
    public void permission(PluginCall call) {
        JSObject o = new JSObject();
        o.put("photos", permState());
        call.resolve(o);
    }

    @PluginMethod
    public void askPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33) requestPermissionForAliases(new String[] { "media", "notifications" }, call, "permDone");
        else requestPermissionForAliases(new String[] { "mediaLegacy" }, call, "permDone");
    }

    @PermissionCallback
    private void permDone(PluginCall call) {
        JSObject o = new JSObject();
        o.put("photos", permState());
        call.resolve(o);
        BackupWorker.schedule(getContext());
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getContext().getPackageName(), null));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }

    /** Écran allumé pendant le gros import (l'appli ouverte va plus vite). */
    @PluginMethod
    public void keepAwake(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        getActivity().runOnUiThread(() -> {
            if (on) getActivity().getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getActivity().getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            call.resolve();
        });
    }

    @PluginMethod
    public void start(PluginCall call) {
        BackupWorker.runNow(getContext());
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        BackupWorker.stop(getContext());
        call.resolve();
    }

    /** Compte ce qui reste à envoyer sans rien envoyer (utile à l'ouverture). */
    @PluginMethod
    public void status(PluginCall call) {
        Store s = new Store(getContext());
        if (!Status.running && Status.total == 0 && s.configured() && BackupEngine.hasMediaPermission(getContext())) {
            new Thread(() -> {
                try {
                    BackupEngine eng = new BackupEngine(getContext());
                    java.util.List<BackupEngine.Item> all = eng.scan();
                    java.util.Set<String> done = s.done();
                    int n = 0;
                    for (BackupEngine.Item it : all) if (done.contains(it.id)) n++;
                    Status.total = all.size();
                    Status.done.set(n);
                } catch (Exception ignored) {}
                call.resolve(withNet(Status.toJS(s), s));
            }).start();
            return;
        }
        call.resolve(withNet(Status.toJS(s), s));
    }

    private JSObject withNet(JSObject o, Store s) {
        o.put("networkOk", BackupEngine.networkOk(getContext(), s.wifiOnly()));
        o.put("permission", permState());
        return o;
    }

    /** « Tout revérifier » : oublie la liste locale ; le serveur dira ce qui est déjà là. */
    @PluginMethod
    public void resetDone(PluginCall call) {
        new Store(getContext()).resetDone();
        Status.total = 0;
        Status.done.set(0);
        call.resolve();
    }
}
