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
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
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

    static final long MULTIPART_MIN = 48L * 1024 * 1024; // comme le site : au-delà, envoi en morceaux qui reprend
    static final int BATCH = 24;

    /** Élément préparé : original lu, date et métadonnées prêtes. */
    static class Prepared {
        Item it;
        Uri src;
        long size;
        String date;
        JSONObject meta;
        JSONObject exif;
        JSONObject resume; // envoi en morceaux commencé lors d'une passe précédente
    }

    /** Une passe de sauvegarde. Retourne false s'il reste du travail (réseau, temps écoulé, arrêt). */
    public synchronized boolean run(long maxMillis) {
        long t0 = System.currentTimeMillis();
        Status.running = true;
        Status.stopRequested = false;
        Status.resetRun();
        boolean complete = false;
        ExecutorService pool = null;
        try {
            if (!store.configured()) { Status.phase = "idle"; return true; }
            if (!hasMediaPermission(ctx)) { Status.phase = "no-permission"; return true; }
            Status.phase = "scanning";
            List<Item> all = scan();
            Set<String> done = store.done();
            List<Item> todo = new ArrayList<>();
            int doneCount = 0;
            long remaining = 0;
            for (Item it : all) {
                if (done.contains(it.id)) doneCount++;
                else { todo.add(it); remaining += Math.max(0, it.size); }
            }
            Status.total = all.size();
            Status.done.set(doneCount);
            Status.remainingBytes.set(remaining);
            // 3 envois à la fois en Wi-Fi, 2 en données mobiles
            int par = networkOk(ctx, true) ? 3 : 2;
            Status.parallel = par;
            pool = Executors.newFixedThreadPool(par);
            AtomicInteger failuresInARow = new AtomicInteger();
            AtomicBoolean fatal = new AtomicBoolean(false);
            for (int i = 0; i < todo.size(); i += BATCH) {
                if (Status.stopRequested || fatal.get()) return false;
                if (System.currentTimeMillis() - t0 > maxMillis) return false;
                if (!networkOk(ctx, store.wifiOnly())) { Status.phase = store.wifiOnly() ? "waiting-wifi" : "offline"; return false; }
                List<Item> batch = todo.subList(i, Math.min(todo.size(), i + BATCH));

                // 1. lecture des dates et métadonnées (en parallèle)
                Status.phase = "checking";
                List<Future<Prepared>> fp = new ArrayList<>();
                for (Item it : batch) fp.add(pool.submit(() -> prepare(it)));
                List<Prepared> preps = new ArrayList<>();
                for (Future<Prepared> f : fp) {
                    try { preps.add(f.get()); } catch (Exception e) { Status.failedThisRun.incrementAndGet(); }
                }
                if (preps.isEmpty()) continue;

                // 2. une seule demande au site pour tout le lot : « déjà là » ou liens d'envoi
                JSONArray items = new JSONArray();
                for (Prepared p : preps) {
                    JSONObject one = new JSONObject();
                    if (p.resume != null) {
                        one.put("b", p.resume.getString("b"));
                        one.put("name", p.it.name);
                        one.put("derivedOnly", true);
                    } else {
                        one.put("name", p.it.name);
                        one.put("size", p.size);
                        if (p.date != null) one.put("date", p.date);
                        if (p.size >= MULTIPART_MIN) {
                            one.put("multipart", true);
                            one.put("type", p.it.mime == null ? "application/octet-stream" : p.it.mime);
                        }
                    }
                    items.put(one);
                }
                JSONArray resp;
                try {
                    resp = Http.postJson(store.server() + "/api/upload", store.key(), new JSONObject().put("items", items)).getJSONArray("items");
                } catch (Http.HttpError e) {
                    store.edit().putString("lastError", e.getMessage()).apply();
                    Status.phase = "error";
                    if (e.status == 401 || e.status == 403 || e.status == 413) return true;
                    return false;
                }

                // 3. envois en parallèle
                Status.phase = "uploading";
                List<Future<?>> fu = new ArrayList<>();
                for (int k = 0; k < preps.size() && k < resp.length(); k++) {
                    Prepared p = preps.get(k);
                    JSONObject r = resp.getJSONObject(k);
                    if (r.optBoolean("exists")) {
                        store.markDone(p.it.id, r.optString("b"));
                        Status.done.incrementAndGet();
                        Status.skippedThisRun.incrementAndGet();
                        Status.remainingBytes.addAndGet(-Math.max(0, p.it.size));
                        continue;
                    }
                    fu.add(pool.submit(() -> {
                        if (Status.stopRequested || fatal.get()) return;
                        Status.active.put(p.it.name, 0.0);
                        try {
                            String b = upload(p, r);
                            store.markDone(p.it.id, b);
                            Status.done.incrementAndGet();
                            Status.sentThisRun.incrementAndGet();
                            failuresInARow.set(0);
                        } catch (Http.HttpError e) {
                            Log.w(TAG, "Échec " + p.it.name, e);
                            Status.failedThisRun.incrementAndGet();
                            store.edit().putString("lastError", p.it.name + " : " + e.getMessage()).apply();
                            if (e.status == 401 || e.status == 403 || e.status == 413) fatal.set(true);
                            if (failuresInARow.incrementAndGet() >= 6) fatal.set(true);
                        } catch (Exception e) {
                            Log.w(TAG, "Échec " + p.it.name, e);
                            if (!Status.stopRequested) {
                                Status.failedThisRun.incrementAndGet();
                                store.edit().putString("lastError", p.it.name + " : " + e.getMessage()).apply();
                                if (failuresInARow.incrementAndGet() >= 6) fatal.set(true);
                            }
                        } finally {
                            Status.active.remove(p.it.name);
                            Status.remainingBytes.addAndGet(-Math.max(0, p.it.size));
                        }
                    }));
                }
                for (Future<?> f : fu) {
                    try { f.get(); } catch (Exception ignored) {}
                }
            }
            if (fatal.get()) { Status.phase = "error"; return false; }
            Status.phase = Status.failedThisRun.get() > 0 ? "error" : "done";
            if (Status.failedThisRun.get() == 0) store.edit().putString("lastError", "").apply();
            complete = true;
            return true;
        } catch (Exception e) {
            Log.e(TAG, "Sauvegarde interrompue", e);
            Status.phase = "error";
            store.edit().putString("lastError", String.valueOf(e.getMessage())).apply();
            return false;
        } finally {
            if (pool != null) pool.shutdownNow();
            Status.running = false;
            Status.active.clear();
            Status.parallel = 0;
            store.edit().putLong("lastRun", System.currentTimeMillis()).putInt("failed", Status.failedThisRun.get()).apply();
            if (!complete && (Status.phase.equals("uploading") || Status.phase.equals("checking"))) Status.phase = "paused";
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

    /** Lit la date de prise de vue et les métadonnées (comme le site). */
    Prepared prepare(Item it) throws Exception {
        Prepared p = new Prepared();
        p.it = it;
        p.src = originalUri(it);
        p.size = realSize(p.src, it.size);
        JSONObject meta = new JSONObject();
        meta.put("originalName", it.name);
        meta.put("size", p.size);
        meta.put("type", it.mime == null ? "" : it.mime);
        meta.put("kind", it.video ? "video" : "image");
        meta.put("source", "appli Android");
        String date = null;
        String dateSource = "appli";
        JSONObject exif = new JSONObject();
        if (!it.video) {
            try (InputStream in = cr.openInputStream(p.src)) {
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
                mr.setDataSource(ctx, p.src);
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
        p.date = date;
        p.meta = meta;
        p.exif = exif;
        p.resume = store.multipartState(it.id);
        if (p.resume != null && p.resume.optLong("size") != p.size) { store.clearMultipart(it.id); p.resume = null; }
        return p;
    }

    /** Envoie un élément préparé avec les liens du site ; retourne son identifiant Photo + (base). */
    String upload(Prepared p, JSONObject r) throws Exception {
        Item it = p.it;
        if (r.has("error")) throw new Http.HttpError(400, r.getString("error"));
        String b = p.resume != null ? p.resume.getString("b") : r.optString("b");
        AtomicLong lastSent = new AtomicLong();
        Http.Progress prog = (sent) -> {
            Status.bytesThisRun.addAndGet(sent - lastSent.getAndSet(sent));
            Status.active.put(it.name, p.size > 0 ? (double) sent / p.size : 0);
        };

        // 1. l'original, octet pour octet
        if (p.resume != null || r.has("uploadId")) {
            JSONObject st = p.resume;
            if (st == null) {
                st = new JSONObject().put("b", b).put("uploadId", r.getString("uploadId")).put("partSize", r.getLong("partSize")).put("size", p.size);
                store.saveMultipart(it.id, st);
            }
            uploadMultipart(p, st, prog);
            store.clearMultipart(it.id);
        } else {
            IOException last = null;
            for (int i = 0; i < 3; i++) {
                try {
                    lastSent.set(0);
                    Http.put(r.getString("o"), () -> cr.openInputStream(p.src), p.size, it.mime == null ? "application/octet-stream" : it.mime, prog);
                    last = null;
                    break;
                } catch (Http.HttpError e) {
                    throw e;
                } catch (IOException e) {
                    last = e;
                    Status.bytesThisRun.addAndGet(-lastSent.getAndSet(0));
                    if (Status.stopRequested) throw e;
                    Thread.sleep(3000L * (i + 1));
                }
            }
            if (last != null) throw last;
        }

        // 2. vignette et aperçu
        try {
            Bitmap big = cr.loadThumbnail(it.uri, new Size(2048, 2048), null);
            int w = big.getWidth(), h = big.getHeight();
            if (p.exif.optInt("width", 0) == 0) { p.exif.put("width", w); p.exif.put("height", h); }
            byte[] preview = jpeg(big, it.video ? 1280 : 2048, 86);
            byte[] thumb = jpeg(big, 480, 80);
            Http.putBytes(r.getString("t"), thumb, "image/jpeg");
            Http.putBytes(r.getString("p"), preview, "image/jpeg");
        } catch (Exception e) {
            Log.w(TAG, "Vignette impossible " + it.name + " (le site la fera)", e);
        }

        // 3. photo animée (Motion Photo Google / Samsung) : la vidéo collée au JPEG est recopiée à part
        if (!it.video && r.has("v") && p.size > 20000 && p.size < 80_000_000 && it.name.toLowerCase(Locale.ROOT).matches(".*\\.(jpe?g|heic|heif)$")) {
            try {
                byte[] mv = motionVideo(readAll(p.src, p.size));
                if (mv != null) {
                    Http.putBytes(r.getString("v"), mv, "video/mp4");
                    p.meta.put("motion", mv.length);
                }
            } catch (Exception e) {
                Log.w(TAG, "Photo animée illisible " + it.name, e);
            }
        }

        // 4. métadonnées
        p.meta.put("uploadedAt", isoUtc(System.currentTimeMillis()));
        Http.putBytes(r.getString("m"), p.meta.toString().getBytes("UTF-8"), "application/json");
        return b;
    }

    /**
     * Gros fichier : morceaux de 16 Mo envoyés directement au stockage. Après une coupure (réseau, téléphone éteint,
     * appli fermée), seuls les morceaux manquants repartent : l'identifiant d'envoi est gardé sur le téléphone.
     */
    private void uploadMultipart(Prepared p, JSONObject st, Http.Progress prog) throws Exception {
        String api = store.server() + "/api/multipart";
        String b = st.getString("b");
        String uploadId = st.getString("uploadId");
        long partSize = st.getLong("partSize");
        int count = (int) ((p.size + partSize - 1) / partSize);
        Map<Integer, String> etags = new TreeMap<>();
        if (p.resume != null) {
            try {
                JSONArray parts = Http.postJson(api, store.key(), new JSONObject().put("action", "list").put("b", b).put("name", p.it.name).put("uploadId", uploadId)).getJSONArray("parts");
                for (int i = 0; i < parts.length(); i++) {
                    JSONObject q = parts.getJSONObject(i);
                    int n = q.getInt("n");
                    long expect = Math.min(partSize, p.size - (long) (n - 1) * partSize);
                    if (q.optLong("size") == expect) etags.put(n, q.getString("etag"));
                }
            } catch (Http.HttpError e) {
                if (e.status == 410 || e.status == 404) {
                    // envoi expiré côté stockage : on recommencera depuis le début
                    store.clearMultipart(p.it.id);
                    throw new IOException("Envoi expiré, il va recommencer");
                }
                throw e;
            }
        }
        long already = 0;
        for (int n : etags.keySet()) already += Math.min(partSize, p.size - (long) (n - 1) * partSize);
        final long base0 = already;
        if (already > 0) prog.onBytes(already);
        List<Integer> missing = new ArrayList<>();
        for (int n = 1; n <= count; n++) if (!etags.containsKey(n)) missing.add(n);
        long sentSoFar = already;
        for (int i = 0; i < missing.size(); i += 100) {
            List<Integer> group = missing.subList(i, Math.min(missing.size(), i + 100));
            JSONObject urls = Http.postJson(api, store.key(), new JSONObject().put("action", "sign").put("b", b).put("name", p.it.name)
                .put("uploadId", uploadId).put("parts", new JSONArray(group))).getJSONObject("urls");
            for (int n : group) {
                if (Status.stopRequested) throw new IOException("Arrêté");
                final long off = (long) (n - 1) * partSize;
                final long len = Math.min(partSize, p.size - off);
                final long before = sentSoFar;
                String etag = null;
                for (int attempt = 0; attempt < 4 && etag == null; attempt++) {
                    try {
                        etag = Http.put(urls.getString(String.valueOf(n)), () -> openAt(p.src, off, len), len, null, (s) -> prog.onBytes(before + s));
                    } catch (Http.HttpError e) {
                        if (e.status == 403 || e.status == 404) throw e;
                        Thread.sleep(2000L * (attempt + 1));
                    } catch (IOException e) {
                        if (Status.stopRequested) throw e;
                        prog.onBytes(before);
                        Thread.sleep(2000L * (attempt + 1));
                        // réseau coupé : on attend qu'il revienne
                        for (int w = 0; w < 60 && !networkOk(ctx, store.wifiOnly()); w++) Thread.sleep(5000);
                    }
                }
                if (etag == null || etag.isEmpty()) throw new IOException("Morceau " + n + " non envoyé");
                etags.put(n, etag);
                sentSoFar = before + len;
            }
        }
        JSONArray parts = new JSONArray();
        for (Map.Entry<Integer, String> e : etags.entrySet()) parts.put(new JSONObject().put("n", e.getKey()).put("etag", e.getValue()));
        Http.postJson(api, store.key(), new JSONObject().put("action", "complete").put("b", b).put("name", p.it.name).put("uploadId", uploadId).put("parts", parts));
        if (base0 > 0) Log.i(TAG, "Reprise réussie " + p.it.name);
    }

    /** Flux qui commence à `off` et s'arrête après `len` octets. */
    private InputStream openAt(Uri u, long off, long len) throws IOException {
        android.os.ParcelFileDescriptor pfd = cr.openFileDescriptor(u, "r");
        if (pfd == null) throw new IOException("Fichier illisible");
        java.io.FileInputStream fis = new java.io.FileInputStream(pfd.getFileDescriptor()) {
            @Override public void close() throws IOException { super.close(); pfd.close(); }
        };
        fis.getChannel().position(off);
        return new java.io.FilterInputStream(fis) {
            long left = len;
            @Override public int read() throws IOException {
                if (left <= 0) return -1;
                int c = super.read();
                if (c >= 0) left--;
                return c;
            }
            @Override public int read(byte[] buf, int o, int l) throws IOException {
                if (left <= 0) return -1;
                int n = super.read(buf, o, (int) Math.min(l, left));
                if (n > 0) left -= n;
                return n;
            }
        };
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
