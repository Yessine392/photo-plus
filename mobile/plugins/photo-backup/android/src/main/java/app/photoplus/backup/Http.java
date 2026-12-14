package app.photoplus.backup;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/** Petites requêtes HTTP sans dépendance (appels à l'API Photo + et envois directs vers le stockage). */
public class Http {

    public interface Progress { void onBytes(long sent); }
    public interface Source { InputStream open() throws IOException; }

    public static class HttpError extends IOException {
        public final int status;
        public HttpError(int status, String msg) { super(msg); this.status = status; }
    }

    public static JSONObject postJson(String url, String key, JSONObject body) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        try {
            c.setConnectTimeout(20000);
            c.setReadTimeout(60000);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setRequestProperty("Authorization", "Bearer " + key);
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("User-Agent", "PhotoPlusApp Android");
            byte[] b = body.toString().getBytes(StandardCharsets.UTF_8);
            c.setFixedLengthStreamingMode(b.length);
            try (OutputStream os = c.getOutputStream()) { os.write(b); }
            int code = c.getResponseCode();
            String txt = readAll(code >= 400 ? c.getErrorStream() : c.getInputStream());
            JSONObject out;
            try { out = new JSONObject(txt.isEmpty() ? "{}" : txt); } catch (Exception e) { out = new JSONObject(); }
            if (code >= 400) throw new HttpError(code, out.optString("error", "Erreur " + code));
            return out;
        } finally {
            c.disconnect();
        }
    }

    /** PUT d'un contenu de taille connue, avec suivi de progression. Renvoie l'ETag donné par le stockage. */
    public static String put(String url, Source src, long length, String type, Progress progress) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        try {
            c.setConnectTimeout(20000);
            c.setReadTimeout(120000);
            c.setRequestMethod("PUT");
            c.setDoOutput(true);
            if (type != null) c.setRequestProperty("Content-Type", type);
            c.setFixedLengthStreamingMode(length);
            long sent = 0;
            byte[] buf = new byte[256 * 1024];
            try (InputStream in = src.open(); OutputStream os = c.getOutputStream()) {
                int n;
                while ((n = in.read(buf)) > 0) {
                    if (Status.stopRequested) throw new IOException("Arrêté");
                    os.write(buf, 0, n);
                    sent += n;
                    if (progress != null) progress.onBytes(sent);
                }
            }
            int code = c.getResponseCode();
            if (code >= 300) {
                String txt = readAll(c.getErrorStream());
                throw new HttpError(code, "Envoi refusé par le stockage (" + code + ") " + (txt.length() > 200 ? txt.substring(0, 200) : txt));
            }
            String etag = c.getHeaderField("ETag");
            return etag == null ? "" : etag;
        } finally {
            c.disconnect();
        }
    }

    public static void putBytes(String url, byte[] data, String type) throws IOException {
        IOException last = null;
        for (int i = 0; i < 3; i++) {
            try {
                put(url, () -> new java.io.ByteArrayInputStream(data), data.length, type, null);
                return;
            } catch (IOException e) {
                last = e;
                if (Status.stopRequested) break;
                try { Thread.sleep(1500L * (i + 1)); } catch (InterruptedException ignored) {}
            }
        }
        throw last;
    }

    static String readAll(InputStream in) throws IOException {
        if (in == null) return "";
        try (InputStream is = in) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) bo.write(buf, 0, n);
            return bo.toString("UTF-8");
        }
    }
}
