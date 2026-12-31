package com.gainopia.vectorai;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

final class BundleUpdater {
    private static final String RELEASE_API = "https://api.github.com/repos/Gainopia/vector-ai/releases/latest";
    private static final String RELEASES_PAGE = "https://github.com/Gainopia/vector-ai/releases/latest";
    private static final long MAX_BYTES = 100L * 1024 * 1024;
    private static final Pattern VERSION = Pattern.compile("^[0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9}$");
    private static final Pattern HASH = Pattern.compile("^[a-fA-F0-9]{64}$");
    private static final Set<String> WEB_EXTENSIONS = new HashSet<>(Arrays.asList(
            ".html", ".js", ".css", ".svg", ".webmanifest", ".json", ".txt", ".map", ".png", ".jpg", ".jpeg",
            ".webp", ".gif", ".avif", ".ico", ".woff", ".woff2", ".ttf", ".otf", ".wasm"));
    private final Context context;
    private final File root;
    private final File active;
    private final File previous;
    private final File pending;

    BundleUpdater(Context context) {
        this.context = context.getApplicationContext();
        root = new File(context.getFilesDir(), "updates");
        active = new File(root, "active.txt");
        previous = new File(root, "previous.txt");
        pending = new File(root, "pending.txt");
        if (pending.exists()) rollback();
    }

    synchronized JSONObject check() throws Exception {
        JSONObject release = new JSONObject(new String(download(RELEASE_API, 2 * 1024 * 1024), StandardCharsets.UTF_8));
        String version = release.optString("tag_name", "").replaceFirst("^v", "");
        String notes = release.optString("body", "");
        JSONObject manifest = null;
        if (VERSION.matcher(version).matches()) {
            JSONArray assets = release.optJSONArray("assets");
            String expectedManifestUrl = assetUrl(version, "update-manifest.json");
            if (assets != null) {
                for (int i = 0; i < assets.length(); i++) {
                    JSONObject asset = assets.optJSONObject(i);
                    if (asset == null || !"update-manifest.json".equals(asset.optString("name"))) continue;
                    if (!expectedManifestUrl.equals(asset.optString("browser_download_url"))) break;
                    try {
                        JSONObject candidate = new JSONObject(new String(download(expectedManifestUrl, 1024 * 1024), StandardCharsets.UTF_8));
                        if (valid(candidate, version)) manifest = candidate;
                    } catch (Exception error) {
                        Log.i("vector-ai", "Update manifest unavailable; installer fallback will be shown.", error);
                    }
                    break;
                }
            }
        }
        JSONObject result = new JSONObject();
        result.put("version", version);
        result.put("requiresInstaller", manifest == null || manifest.optBoolean("requires_installer", true));
        result.put("manifest", manifest == null ? JSONObject.NULL : manifest);
        result.put("hasOverride", activeRoot() != null);
        result.put("installerUrl", RELEASES_PAGE);
        result.put("notes", manifest == null ? notes : manifest.optString("notes", notes));
        return result;
    }

    synchronized void install() throws Exception {
        JSONObject info = check();
        JSONObject manifest = info.optJSONObject("manifest");
        if (manifest == null || !valid(manifest, info.optString("version")) || manifest.optBoolean("requires_installer", true))
            throw new IllegalArgumentException("This release requires the installer or has no valid web bundle.");

        String version = manifest.getString("version");
        byte[] zip = download(manifest.getString("wwwroot_zip_url"), MAX_BYTES);
        byte[] expected = hex(manifest.getString("sha256"));
        byte[] actual = MessageDigest.getInstance("SHA-256").digest(zip);
        if (!MessageDigest.isEqual(expected, actual)) {
            reset();
            throw new IllegalArgumentException("The web bundle SHA-256 does not match the manifest.");
        }

        if (!root.exists() && !root.mkdirs()) throw new IllegalStateException("Could not create update storage.");
        File stage = new File(root, ".stage-" + UUID.randomUUID());
        if (!stage.mkdir()) throw new IllegalStateException("Could not prepare the web bundle.");
        try {
            extract(zip, stage);
            File versionRoot = new File(root, version);
            File target = new File(versionRoot, "wwwroot");
            if (!versionRoot.exists() && !versionRoot.mkdir()) throw new IllegalStateException("Could not create the version folder.");
            deleteTree(target);
            if (!stage.renameTo(target)) throw new IllegalStateException("Could not activate the web bundle.");

            writeMarker(previous, activeVersion());
            writeMarker(pending, version);
            writeMarker(active, version);
        } catch (Exception error) {
            deleteTree(stage);
            reset();
            throw error;
        }
    }

    synchronized void ready() {
        deleteMarker(pending);
        deleteMarker(previous);
    }

    synchronized boolean hasPending() {
        return pending.exists();
    }

    synchronized boolean rollback() {
        if (!pending.exists()) return false;
        writeMarker(active, readVersion(previous));
        deleteMarker(pending);
        deleteMarker(previous);
        return true;
    }

    synchronized void reset() {
        deleteMarker(pending);
        deleteMarker(previous);
        deleteMarker(active);
    }

    InputStream openAsset(String relativePath) throws Exception {
        String clean = relativePath.replace('\\', '/');
        while (clean.startsWith("/")) clean = clean.substring(1);
        if (clean.startsWith("assets/")) clean = clean.substring("assets/".length());
        if (clean.startsWith("/") || clean.isEmpty()) return null;
        for (String part : clean.split("/")) if (part.isEmpty() || ".".equals(part) || "..".equals(part)) return null;
        File override = activeRoot();
        InputStream source = null;
        if (override != null) {
            File candidate = new File(override, clean);
            if (candidate.getCanonicalPath().startsWith(override.getCanonicalPath() + File.separator) && candidate.isFile()) {
                source = new FileInputStream(candidate);
            }
        }
        if (source == null) {
            try {
                source = context.getAssets().open(clean);
            } catch (java.io.IOException ignored) {
                return null;
            }
        }
        if (!"index.html".equals(clean) && !"sw.js".equals(clean)) return source;
        try (InputStream input = source; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
            byte[] bytes = output.toByteArray();
            if ("index.html".equals(clean) || "sw.js".equals(clean))
                bytes = new String(bytes, StandardCharsets.UTF_8).replace("__VERSION__", bundleVersion()).getBytes(StandardCharsets.UTF_8);
            return new ByteArrayInputStream(bytes);
        }
    }

    private File activeRoot() {
        String version = activeVersion();
        if (version == null) return null;
        File webRoot = new File(new File(root, version), "wwwroot");
        try {
            String base = root.getCanonicalPath() + File.separator;
            if (!webRoot.getCanonicalPath().startsWith(base) || !new File(webRoot, "index.html").isFile()) return null;
            return webRoot;
        } catch (Exception ignored) {
            return null;
        }
    }

    private String activeVersion() {
        return readVersion(active);
    }

    private static boolean valid(JSONObject manifest, String version) {
        if (!version.equals(manifest.optString("version")) || !VERSION.matcher(version).matches()
                || !HASH.matcher(manifest.optString("sha256")).matches()
                || !manifest.has("requires_installer") || manifest.isNull("requires_installer")
                || !(manifest.opt("requires_installer") instanceof Boolean)
                || !manifest.has("notes") || !(manifest.opt("notes") instanceof String)) return false;
        return assetUrl(version, "wwwroot.zip").equals(manifest.optString("wwwroot_zip_url"));
    }

    private static String assetUrl(String version, String name) {
        return "https://github.com/Gainopia/vector-ai/releases/download/v" + version + "/" + name;
    }

    private static byte[] download(String url, long maxBytes) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setConnectTimeout(10000);
        connection.setReadTimeout(30000);
        connection.setRequestProperty("User-Agent", "vector-ai-android");
        connection.setRequestProperty("Accept", "application/vnd.github+json");
        try {
            int status = connection.getResponseCode();
            if (!"https".equalsIgnoreCase(connection.getURL().getProtocol())) throw new java.io.IOException("Update downloads must use HTTPS.");
            if (status < 200 || status >= 300) throw new java.io.IOException("Update download failed (HTTP " + status + ").");
            try (InputStream input = connection.getInputStream(); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[16384];
                int count;
                long total = 0;
                while ((count = input.read(buffer)) != -1) {
                    total += count;
                    if (total > maxBytes) throw new java.io.IOException("The web bundle exceeds its allowed size.");
                    output.write(buffer, 0, count);
                }
                return output.toByteArray();
            }
        } finally {
            connection.disconnect();
        }
    }

    private static byte[] hex(String value) {
        byte[] result = new byte[value.length() / 2];
        for (int i = 0; i < result.length; i++) result[i] = (byte) Integer.parseInt(value.substring(i * 2, i * 2 + 2), 16);
        return result;
    }

    private static void extract(byte[] zip, File destination) throws Exception {
        String base = destination.getCanonicalPath() + File.separator;
        long total = 0;
        try (ZipInputStream input = new ZipInputStream(new ByteArrayInputStream(zip))) {
            ZipEntry entry;
            while ((entry = input.getNextEntry()) != null) {
                String name = entry.getName().replace('\\', '/');
                String[] parts = name.endsWith("/") ? name.substring(0, name.length() - 1).split("/") : name.split("/");
                if (name.startsWith("/") || parts.length == 0) throw new java.io.IOException("The web bundle contains an unsafe path.");
                for (String part : parts) if (part.isEmpty() || ".".equals(part) || "..".equals(part)) throw new java.io.IOException("The web bundle contains an unsafe path.");
                File target = new File(destination, name);
                if (!target.getCanonicalPath().startsWith(base)) throw new java.io.IOException("The web bundle contains an unsafe path.");
                if (entry.isDirectory()) {
                    if (!target.mkdirs() && !target.isDirectory()) throw new java.io.IOException("Could not extract the web bundle.");
                    continue;
                }
                String lower = name.toLowerCase(Locale.ROOT);
                int extensionAt = lower.lastIndexOf('.');
                if (extensionAt < 0 || !WEB_EXTENSIONS.contains(lower.substring(extensionAt)))
                    throw new java.io.IOException("The web bundle contains a non-web file.");
                File parent = target.getParentFile();
                if (!parent.mkdirs() && !parent.isDirectory()) throw new java.io.IOException("Could not extract the web bundle.");
                if (target.exists()) throw new java.io.IOException("The web bundle contains a duplicate path.");
                try (FileOutputStream output = new FileOutputStream(target, false)) {
                    byte[] buffer = new byte[16384];
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        total += count;
                        if (total > MAX_BYTES) throw new java.io.IOException("The web bundle expands beyond its allowed size.");
                        output.write(buffer, 0, count);
                    }
                }
            }
        }
        if (!new File(destination, "index.html").isFile()) throw new java.io.IOException("The web bundle does not contain index.html.");
    }

    private static String readVersion(File marker) {
        try (InputStream input = new FileInputStream(marker); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[128];
            int count;
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
            String version = new String(output.toByteArray(), StandardCharsets.UTF_8).trim();
            return VERSION.matcher(version).matches() ? version : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private void writeMarker(File marker, String value) {
        try {
            if (value == null) {
                deleteMarker(marker);
                return;
            }
            if (!root.exists() && !root.mkdirs()) throw new java.io.IOException("Could not create update storage.");
            File temporary = new File(root, marker.getName() + ".tmp");
            try (FileOutputStream output = new FileOutputStream(temporary, false)) {
                output.write(value.getBytes(StandardCharsets.UTF_8));
                output.getFD().sync();
            }
            if (marker.exists() && !marker.delete()) throw new java.io.IOException("Could not replace the update marker.");
            if (!temporary.renameTo(marker)) throw new java.io.IOException("Could not activate the update marker.");
        } catch (Exception error) {
            throw new IllegalStateException("Could not update the active web bundle.", error);
        }
    }

    private static void deleteMarker(File marker) {
        if (marker.exists() && !marker.delete()) throw new IllegalStateException("Could not remove the update marker.");
    }

    private String bundleVersion() {
        String version = activeVersion();
        if (version != null) return version;
        try {
            return context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName;
        } catch (Exception ignored) {
            return "0.0.0";
        }
    }

    private static void deleteTree(File target) {
        if (!target.exists()) return;
        File[] children = target.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        target.delete();
    }
}
