package app.photoplus.backup;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.media.MediaMetadataRetriever;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.util.Log;
import android.util.Size;
import androidx.core.content.ContextCompat;
import androidx.exifinterface.media.ExifInterface;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Sauvegarde de la pellicule : chaque photo ou vidéo est envoyée octet pour octet (HEIC, JPEG, photos animées,
 * vidéos), puis une vignette, un aperçu et les métadonnées, exactement comme le fait le site.
 * Les doublons sont évités deux fois : liste locale des éléments déjà envoyés, puis le serveur répond
 * « exists » quand le même fichier (même nom, même date, même taille) est déjà dans la photothèque.
 */
public class BackupEngine {

    private static final String TAG = "PhotoPlusBackup";

    static class Item {
        String id;
        Uri uri;
        String name;
        String mime;
        boolean video;
        long size;
        long taken;
        long durationMs;
        int width;
        int height;
    }

    private final Context ctx;
    private final Store store;
    private final ContentResolver cr;

    public BackupEngine(Context ctx) {
        this.ctx = ctx.getApplicationContext();
        this.store = new Store(ctx);
        this.cr = this.ctx.getContentResolver();
    }

    public static boolean hasMediaPermission(Context c) {
        if (Build.VERSION.SDK_INT >= 33) {
            return granted(c, Manifest.permission.READ_MEDIA_IMAGES) || granted(c, Manifest.permission.READ_MEDIA_VIDEO)
                || (Build.VERSION.SDK_INT >= 34 && granted(c, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED));
        }
        return granted(c, Manifest.permission.READ_EXTERNAL_STORAGE);
    }

    public static boolean fullMediaPermission(Context c) {
        if (Build.VERSION.SDK_INT >= 33) return granted(c, Manifest.permission.READ_MEDIA_IMAGES);
        return granted(c, Manifest.permission.READ_EXTERNAL_STORAGE);
    }

    static boolean granted(Context c, String p) {
        return ContextCompat.checkSelfPermission(c, p) == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean networkOk(Context c, boolean wifiOnly) {
        ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return false;
        Network n = cm.getActiveNetwork();
        if (n == null) return false;
        NetworkCapabilities caps = cm.getNetworkCapabilities(n);
        if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return false;
        return !wifiOnly || caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
    }

    /** Liste des photos et vidéos à sauvegarder (les plus récentes d'abord). */
    List<Item> scan() {
        List<Item> out = new ArrayList<>();
        Uri files = MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL);
        String[] cols = {
            MediaStore.Files.FileColumns._ID, MediaStore.Files.FileColumns.MEDIA_TYPE, MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.DATE_TAKEN, MediaStore.MediaColumns.DATE_ADDED,
            MediaStore.MediaColumns.MIME_TYPE, MediaStore.MediaColumns.DURATION, MediaStore.MediaColumns.WIDTH,
            MediaStore.MediaColumns.HEIGHT, MediaStore.MediaColumns.VOLUME_NAME, MediaStore.MediaColumns.RELATIVE_PATH,
        };
        StringBuilder sel = new StringBuilder("(" + MediaStore.Files.FileColumns.MEDIA_TYPE + "=" + MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE);
        if (store.videos()) sel.append(" OR " + MediaStore.Files.FileColumns.MEDIA_TYPE + "=" + MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO);
        sel.append(")");
        List<String> args = new ArrayList<>();
        if (store.cameraOnly()) {
            // dossier de l'appareil photo (DCIM/Camera, DCIM/100ANDRO…) et captures d'écran
            sel.append(" AND (" + MediaStore.MediaColumns.RELATIVE_PATH + " LIKE ? OR " + MediaStore.MediaColumns.RELATIVE_PATH + " LIKE ?)");
            args.add("DCIM/%");
            args.add("Pictures/Screenshots%");
        }
        long since = store.since();
        if (since > 0) {
            sel.append(" AND (" + MediaStore.MediaColumns.DATE_TAKEN + " >= ? OR (" + MediaStore.MediaColumns.DATE_TAKEN + " IS NULL AND "
                + MediaStore.MediaColumns.DATE_ADDED + " >= ?))");
            args.add(String.valueOf(since));
            args.add(String.valueOf(since / 1000));
        }
        String order = MediaStore.MediaColumns.DATE_TAKEN + " DESC";
        try (Cursor c = cr.query(files, cols, sel.toString(), args.toArray(new String[0]), order)) {
            if (c == null) return out;
            while (c.moveToNext()) {
                Item it = new Item();
                long id = c.getLong(0);
                it.video = c.getInt(1) == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO;
                it.name = c.getString(2);
                it.size = c.getLong(3);
                it.taken = c.isNull(4) ? c.getLong(5) * 1000 : c.getLong(4);
                it.mime = c.getString(6);
                it.durationMs = c.isNull(7) ? 0 : c.getLong(7);
                it.width = c.getInt(8);
                it.height = c.getInt(9);
                String vol = c.getString(10);
                if (vol == null) vol = MediaStore.VOLUME_EXTERNAL_PRIMARY;
                Uri base = it.video ? MediaStore.Video.Media.getContentUri(vol) : MediaStore.Images.Media.getContentUri(vol);
                it.uri = ContentUris.withAppendedId(base, id);
                it.id = String.valueOf(id);
                if (it.name == null) it.name = (it.video ? "VID_" : "IMG_") + id + (it.video ? ".mp4" : ".jpg");
                out.add(it);
            }
        }
        return out;
    }

    /** Une passe de sauvegarde. Retourne false s'il reste du travail (réseau, temps écoulé, arrêt). */
    public synchronized boolean run(long maxMillis) {
        long t0 = System.currentTimeMillis();
        Status.running = true;
        Status.stopRequested = false;
        Status.sentThisRun = 0;
        Status.skippedThisRun = 0;
        Status.failedThisRun = 0;
        Status.bytesThisRun = 0;
        Status.current = "";
        boolean complete = false;
        try {
            if (!store.configured()) { Status.phase = "idle"; return true; }
            if (!hasMediaPermission(ctx)) { Status.phase = "no-permission"; return true; }
            Status.phase = "scanning";
            List<Item> all = scan();
            Set<String> done = store.done();
            List<Item> todo = new ArrayList<>();
            int doneCount = 0;
            for (Item it : all) {
                if (done.contains(it.id)) doneCount++;
                else todo.add(it);
            }
            Status.total = all.size();
            Status.done = doneCount;
            int failures = 0;
            for (Item it : todo) {
                if (Status.stopRequested) return false;
                if (System.currentTimeMillis() - t0 > maxMillis) return false;
                if (!networkOk(ctx, store.wifiOnly())) { Status.phase = store.wifiOnly() ? "waiting-wifi" : "offline"; return false; }
                Status.phase = "uploading";
                Status.current = it.name;
                Status.fileProgress = 0;
                try {
                    String b = uploadOne(it);
                    store.markDone(it.id, b);
                    Status.done++;
                    failures = 0;
                } catch (Http.HttpError e) {
                    Log.w(TAG, "Échec " + it.name, e);
                    Status.failedThisRun++;
                    store.edit().putString("lastError", it.name + " : " + e.getMessage()).apply();
                    if (e.status == 401 || e.status == 403 || e.status == 413) { Status.phase = "error"; return true; }
                    if (++failures >= 5) { Status.phase = "error"; return false; }
                } catch (Exception e) {
                    Log.w(TAG, "Échec " + it.name, e);
                    if (Status.stopRequested) return false;
                    Status.failedThisRun++;
                    store.edit().putString("lastError", it.name + " : " + e.getMessage()).apply();
                    if (++failures >= 5) { Status.phase = "error"; return false; }
                }
            }
            Status.phase = Status.failedThisRun > 0 ? "error" : "done";
            if (Status.failedThisRun == 0) store.edit().putString("lastError", "").apply();
            complete = true;
            return true;
        } catch (Exception e) {
            Log.e(TAG, "Sauvegarde interrompue", e);
            Status.phase = "error";
            store.edit().putString("lastError", String.valueOf(e.getMessage())).apply();
            return false;
        } finally {
            Status.running = false;
            Status.current = "";
            store.edit().putLong("lastRun", System.currentTimeMillis()).putInt("failed", Status.failedThisRun).apply();
            if (!complete && Status.phase.equals("uploading")) Status.phase = "paused";
        }
    }

    private Uri originalUri(Item it) {
        // sans cela, Android retire le lieu GPS du fichier lu : l'original ne serait plus identique
        if (granted(ctx, Manifest.permission.ACCESS_MEDIA_LOCATION)) {
            try { return MediaStore.setRequireOriginal(it.uri); } catch (Exception ignored) {}
        }
        return it.uri;
    }

    private long realSize(Uri u, long fallback) {
        try (AssetFileDescriptor fd = cr.openAssetFileDescriptor(u, "r")) {
            if (fd != null && fd.getLength() > 0) return fd.getLength();
        } catch (Exception ignored) {}
        return fallback;
    }

    static String localIso(long ms) {
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
        return f.format(new Date(ms));
    }

    /** Envoie un élément ; retourne son identifiant Photo + (base). */
    String uploadOne(Item it) throws Exception {
        Uri src = originalUri(it);
        long size = realSize(src, it.size);
        JSONObject meta = new JSONObject();
        meta.put("originalName", it.name);
        meta.put("size", size);
        meta.put("type", it.mime == null ? "" : it.mime);
        meta.put("kind", it.video ? "video" : "image");
        meta.put("source", "appli Android");
        String date = null;
        String dateSource = "appli";
        JSONObject exif = new JSONObject();
        if (!it.video) {
            try (InputStream in = cr.openInputStream(src)) {
                if (in != null) {
                    ExifInterface ex = new ExifInterface(in);
                    String dto = ex.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL);
                    if (dto == null) dto = ex.getAttribute(ExifInterface.TAG_DATETIME);
                    if (dto != null && dto.matches("\\d{4}:\\d{2}:\\d{2} \\d{2}:\\d{2}:\\d{2}.*") && !dto.startsWith("0000")) {
                        date = dto.substring(0, 4) + "-" + dto.substring(5, 7) + "-" + dto.substring(8, 10) + "T" + dto.substring(11, 19);
                        dateSource = "exif";
                    }
                    putIf(exif, "make", ex.getAttribute(ExifInterface.TAG_MAKE));
                    putIf(exif, "model", ex.getAttribute(ExifInterface.TAG_MODEL));
                    putIf(exif, "lens", ex.getAttribute(ExifInterface.TAG_LENS_MODEL));
                    putIf(exif, "software", ex.getAttribute(ExifInterface.TAG_SOFTWARE));
                    putIf(exif, "offset", ex.getAttribute(ExifInterface.TAG_OFFSET_TIME_ORIGINAL));
                    int iso = ex.getAttributeInt(ExifInterface.TAG_PHOTOGRAPHIC_SENSITIVITY, 0);
                    if (iso > 0) exif.put("iso", iso);
                    double fn = ex.getAttributeDouble(ExifInterface.TAG_F_NUMBER, 0);
                    if (fn > 0) exif.put("fNumber", fn);
                    double et = ex.getAttributeDouble(ExifInterface.TAG_EXPOSURE_TIME, 0);
                    if (et > 0) exif.put("exposure", et);
                    double fl = ex.getAttributeDouble(ExifInterface.TAG_FOCAL_LENGTH, 0);
                    if (fl > 0) exif.put("focal", fl);
                    double[] ll = ex.getLatLong();
                    if (ll != null && !(ll[0] == 0 && ll[1] == 0)) {
                        JSONObject g = new JSONObject();
                        g.put("lat", round6(ll[0]));
                        g.put("lon", round6(ll[1]));
                        meta.put("gps", g);
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "EXIF illisible " + it.name, e);
            }
        } else {
            MediaMetadataRetriever mr = new MediaMetadataRetriever();
            try {
                mr.setDataSource(ctx, src);
                String loc = mr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_LOCATION);
                if (loc != null) {
                    Matcher m = Pattern.compile("([+-]\\d+(?:\\.\\d+)?)([+-]\\d+(?:\\.\\d+)?)").matcher(loc);
                    if (m.find()) {
                        JSONObject g = new JSONObject();
                        g.put("lat", round6(Double.parseDouble(m.group(1))));
                        g.put("lon", round6(Double.parseDouble(m.group(2))));
                        meta.put("gps", g);
                    }
                }
            } catch (Exception ignored) {
            } finally {
                try { mr.release(); } catch (Exception ignored) {}
            }
            if (it.durationMs > 0) meta.put("duration", it.durationMs / 1000.0);
        }
        if (date == null && it.taken > 0) date = localIso(it.taken);
        if (date != null) {
            meta.put("date", date);
            meta.put("dateSource", dateSource);
        }
        if (it.width > 0) { exif.put("width", it.width); exif.put("height", it.height); }
        meta.put("exif", exif);

        // 1. demande des liens d'envoi (le serveur répond « exists » si ce fichier est déjà là)
        JSONObject req = new JSONObject();
        JSONObject one = new JSONObject();
        one.put("name", it.name);
        one.put("size", size);
        if (date != null) one.put("date", date);
        req.put("items", new JSONArray().put(one));
        JSONObject r = Http.postJson(store.server() + "/api/upload", store.key(), req).getJSONArray("items").getJSONObject(0);
        if (r.has("error")) throw new Http.HttpError(400, r.getString("error"));
        String b = r.optString("b");
        if (r.optBoolean("exists")) {
            Status.skippedThisRun++;
            return b;
        }

        // 2. l'original, octet pour octet
        final Uri fsrc = src;
        final long fsize = size;
        IOException last = null;
        for (int i = 0; i < 2; i++) {
            try {
                Http.put(r.getString("o"), () -> cr.openInputStream(fsrc), size, it.mime == null ? "application/octet-stream" : it.mime, (sent) -> {
                    Status.fileProgress = fsize > 0 ? (double) sent / fsize : 0;
                });
                last = null;
                break;
            } catch (Http.HttpError e) {
                throw e;
            } catch (IOException e) {
                last = e;
                if (Status.stopRequested) throw e;
                Thread.sleep(3000);
            }
        }
        if (last != null) throw last;
        Status.bytesThisRun += size;

        // 3. vignette et aperçu
        try {
            Bitmap big = cr.loadThumbnail(it.uri, new Size(2048, 2048), null);
            int w = big.getWidth(), h = big.getHeight();
            if (exif.optInt("width", 0) == 0) { exif.put("width", w); exif.put("height", h); }
            byte[] preview = jpeg(big, it.video ? 1280 : 2048, 86);
            byte[] thumb = jpeg(big, 480, 80);
            Http.putBytes(r.getString("t"), thumb, "image/jpeg");
            Http.putBytes(r.getString("p"), preview, "image/jpeg");
        } catch (Exception e) {
            Log.w(TAG, "Vignette impossible " + it.name + " (le site la fera)", e);
        }

        // 4. photo animée (Motion Photo Google / Samsung) : la vidéo collée au JPEG est recopiée à part
        if (!it.video && r.has("v") && size > 20000 && size < 80_000_000 && it.name.toLowerCase(Locale.ROOT).matches(".*\\.(jpe?g|heic|heif)$")) {
            try {
                byte[] mv = motionVideo(readAll(src, size));
                if (mv != null) {
                    Http.putBytes(r.getString("v"), mv, "video/mp4");
                    meta.put("motion", mv.length);
                }
            } catch (Exception e) {
                Log.w(TAG, "Photo animée illisible " + it.name, e);
            }
        }

        // 5. métadonnées
        meta.put("uploadedAt", isoUtc(System.currentTimeMillis()));
        Http.putBytes(r.getString("m"), meta.toString().getBytes("UTF-8"), "application/json");
        Status.sentThisRun++;
        return b;
    }

    private byte[] readAll(Uri u, long size) throws IOException {
        try (InputStream in = cr.openInputStream(u)) {
            if (in == null) throw new IOException("Fichier illisible");
            ByteArrayOutputStream bo = new ByteArrayOutputStream((int) Math.max(1024, size));
            byte[] buf = new byte[256 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
            return bo.toByteArray();
        }
    }

    /** Même logique que public/media.js (motionVideo) du site. */
    static byte[] motionVideo(byte[] buf) {
        int headLen = Math.min(buf.length, 256 * 1024);
        String head = new String(buf, 0, headLen, java.nio.charset.StandardCharsets.ISO_8859_1);
        if (!Pattern.compile("MotionPhoto|MicroVideo|MotionPhoto_Data", Pattern.CASE_INSENSITIVE).matcher(head).find()) {
            int from = Math.max(0, buf.length - 64);
            String tail = new String(buf, from, buf.length - from, java.nio.charset.StandardCharsets.ISO_8859_1);
            if (!tail.contains("SEFT")) return null;
        }
        int start = -1;
        Matcher m = Pattern.compile("MicroVideoOffset=\"(\\d+)\"").matcher(head);
        Matcher m2 = Pattern.compile("Semantic=\"MotionPhoto\"[^>]*?Length=\"(\\d+)\"").matcher(head);
        Matcher m3 = Pattern.compile("Length=\"(\\d+)\"[^>]*?Semantic=\"MotionPhoto\"").matcher(head);
        String off = m.find() ? m.group(1) : m2.find() ? m2.group(1) : m3.find() ? m3.group(1) : null;
        if (off != null) {
            try {
                int s = buf.length - Integer.parseInt(off);
                if (isFtyp(buf, s)) start = s;
            } catch (NumberFormatException ignored) {}
        }
        if (start < 0) {
            for (int i = (int) (buf.length * 0.1); i < buf.length - 8; i++) {
                if (buf[i + 4] == 0x66 && isFtyp(buf, i)) {
                    int sz = ((buf[i] & 0xff) << 24) | ((buf[i + 1] & 0xff) << 16) | ((buf[i + 2] & 0xff) << 8) | (buf[i + 3] & 0xff);
                    if (sz >= 8 && sz <= 64) { start = i; break; }
                }
            }
        }
        if (start < 0 || buf.length - start < 10000) return null;
        byte[] out = new byte[buf.length - start];
        System.arraycopy(buf, start, out, 0, out.length);
        return out;
    }

    static boolean isFtyp(byte[] b, int i) {
        return i >= 0 && i + 8 <= b.length && b[i + 4] == 0x66 && b[i + 5] == 0x74 && b[i + 6] == 0x79 && b[i + 7] == 0x70;
    }

    static byte[] jpeg(Bitmap src, int max, int quality) {
        int w = src.getWidth(), h = src.getHeight();
        float k = Math.min(1f, (float) max / Math.max(w, h));
        Bitmap bm = k < 1f ? Bitmap.createScaledBitmap(src, Math.round(w * k), Math.round(h * k), true) : src;
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        bm.compress(Bitmap.CompressFormat.JPEG, quality, bo);
        return bo.toByteArray();
    }

    static void putIf(JSONObject o, String k, String v) throws Exception {
        if (v != null && !v.trim().isEmpty()) o.put(k, v.trim());
    }

    static double round6(double v) { return Math.round(v * 1e6) / 1e6; }

    static String isoUtc(long ms) {
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        f.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
        return f.format(new Date(ms));
    }
}
