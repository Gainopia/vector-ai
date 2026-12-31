using System;
using System.Collections.Generic;
using System.IO.Compression;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

static class UpdateBundle
{
    const string ReleasesApi = "https://api.github.com/repos/Gainopia/vector-ai/releases/latest";
    const string ReleasesPage = "https://github.com/Gainopia/vector-ai/releases/latest";
    const long MaxArchiveBytes = 100 * 1024 * 1024;
    static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "vector-ai", "updates");
    static readonly string ActiveFile = Path.Combine(Root, "active.txt");
    static readonly string PreviousFile = Path.Combine(Root, "previous.txt");
    static readonly string PendingFile = Path.Combine(Root, "pending.txt");
    static readonly Regex VersionPattern = new(@"^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$", RegexOptions.CultureInvariant);
    static readonly Regex HashPattern = new(@"^[a-fA-F0-9]{64}$", RegexOptions.CultureInvariant);
    static readonly HashSet<string> WebExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".html", ".js", ".css", ".svg", ".webmanifest", ".json", ".txt", ".map", ".png", ".jpg", ".jpeg",
        ".webp", ".gif", ".avif", ".ico", ".woff", ".woff2", ".ttf", ".otf", ".wasm",
    };
    static readonly HttpClient Http = CreateClient();

    public record Manifest(
        string version,
        [property: System.Text.Json.Serialization.JsonPropertyName("requires_installer")] bool RequiresInstaller,
        [property: System.Text.Json.Serialization.JsonPropertyName("wwwroot_zip_url")] string WwwrootZipUrl,
        string sha256,
        string notes);
    public record UpdateInfo(string Version, bool RequiresInstaller, Manifest? Manifest, bool HasOverride, string InstallerUrl, string Notes);

    static HttpClient CreateClient()
    {
        var client = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
        client.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("vector-ai", "1.0"));
        client.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
        return client;
    }

    public static void RecoverPending()
    {
        if (File.Exists(PendingFile)) Rollback();
    }

    public static string BundledRoot => Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "wwwroot")) + Path.DirectorySeparatorChar;
    public static string ActiveVersion => ReadVersion(ActiveFile) ?? typeof(UpdateBundle).Assembly.GetName().Version?.ToString(3) ?? "0.0.0";
    public static string ActiveRoot
    {
        get
        {
            var version = ReadVersion(ActiveFile);
            if (version is null) return BundledRoot;
            var path = Path.GetFullPath(Path.Combine(Root, version, "wwwroot")) + Path.DirectorySeparatorChar;
            return Directory.Exists(path) && File.Exists(Path.Combine(path, "index.html")) ? path : BundledRoot;
        }
    }

    public static async Task<UpdateInfo> CheckAsync()
    {
        var release = Encoding.UTF8.GetString(await DownloadAsync(ReleasesApi, 2 * 1024 * 1024));
        using var doc = JsonDocument.Parse(release);
        var tag = doc.RootElement.TryGetProperty("tag_name", out var tagElement) ? tagElement.GetString() ?? "" : "";
        var version = tag.StartsWith('v') ? tag[1..] : tag;
        var notes = doc.RootElement.TryGetProperty("body", out var body) ? body.GetString() ?? "" : "";
        if (!VersionPattern.IsMatch(version))
            return new UpdateInfo("", true, null, HasOverride(), ReleasesPage, notes);

        Manifest? manifest = null;
        if (doc.RootElement.TryGetProperty("assets", out var assets) && assets.ValueKind == JsonValueKind.Array)
        {
            foreach (var asset in assets.EnumerateArray())
            {
                if (!asset.TryGetProperty("name", out var name) || name.GetString() != "update-manifest.json") continue;
                var expectedUrl = AssetUrl(version, "update-manifest.json");
                if (!asset.TryGetProperty("browser_download_url", out var url) || url.GetString() != expectedUrl) break;
                try
                {
                    var json = Encoding.UTF8.GetString(await DownloadAsync(expectedUrl, 1024 * 1024));
                    manifest = ParseManifest(json, version);
                }
                catch (Exception e) when (e is JsonException or HttpRequestException or TaskCanceledException or InvalidDataException)
                {
                    manifest = null;
                }
                break;
            }
        }
        return new UpdateInfo(version, manifest is null || manifest.RequiresInstaller, manifest, HasOverride(), ReleasesPage, manifest?.notes ?? notes);
    }

    public static async Task InstallAsync()
    {
        var info = await CheckAsync();
        if (info.Manifest is not { RequiresInstaller: false } manifest || !Valid(manifest, manifest.version))
            throw new InvalidDataException("This release requires the installer or has no valid web bundle.");

        var bytes = await DownloadAsync(manifest.WwwrootZipUrl, MaxArchiveBytes);
        var expected = Convert.FromHexString(manifest.sha256);
        if (!CryptographicOperations.FixedTimeEquals(SHA256.HashData(bytes), expected))
        {
            Reset();
            throw new InvalidDataException("The web bundle SHA-256 does not match the manifest.");
        }

        Directory.CreateDirectory(Root);
        var versionRoot = Path.Combine(Root, manifest.version);
        var stage = Path.Combine(Root, ".stage-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stage);
        try
        {
            Extract(bytes, stage);
            var finalRoot = Path.Combine(versionRoot, "wwwroot");
            Directory.CreateDirectory(versionRoot);
            if (Directory.Exists(finalRoot)) Directory.Delete(finalRoot, true);
            Directory.Move(stage, finalRoot);

            var previous = ReadVersion(ActiveFile);
            WriteMarker(PreviousFile, previous);
            WriteMarker(PendingFile, manifest.version);
            WriteMarker(ActiveFile, manifest.version);
        }
        catch
        {
            if (Directory.Exists(stage)) Directory.Delete(stage, true);
            Reset();
            throw;
        }
    }

    public static void MarkReady()
    {
        File.Delete(PendingFile);
        File.Delete(PreviousFile);
    }

    public static bool HasPending => File.Exists(PendingFile);

    public static bool Rollback()
    {
        if (!File.Exists(PendingFile)) return false;
        WriteMarker(ActiveFile, ReadVersion(PreviousFile));
        File.Delete(PendingFile);
        File.Delete(PreviousFile);
        return true;
    }

    public static void Reset()
    {
        File.Delete(PendingFile);
        File.Delete(PreviousFile);
        File.Delete(ActiveFile);
    }

    static bool HasOverride() => ReadVersion(ActiveFile) is { } version && File.Exists(Path.Combine(Root, version, "wwwroot", "index.html"));

    static string? ReadVersion(string path)
    {
        try
        {
            var version = File.ReadAllText(path).Trim();
            return VersionPattern.IsMatch(version) ? version : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    static bool Valid(Manifest? m, string version)
    {
        if (m is null || m.version is null || m.version != version || !VersionPattern.IsMatch(m.version)
            || m.sha256 is null || !HashPattern.IsMatch(m.sha256) || m.notes is null || m.WwwrootZipUrl is null)
            return false;
        return m.WwwrootZipUrl == AssetUrl(version, "wwwroot.zip");
    }

    static Manifest? ParseManifest(string json, string version)
    {
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object
            || !root.TryGetProperty("version", out var manifestVersion) || manifestVersion.ValueKind != JsonValueKind.String
            || !root.TryGetProperty("requires_installer", out var installer) || installer.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
            || !root.TryGetProperty("wwwroot_zip_url", out var zipUrl) || zipUrl.ValueKind != JsonValueKind.String
            || !root.TryGetProperty("sha256", out var hash) || hash.ValueKind != JsonValueKind.String
            || !root.TryGetProperty("notes", out var notes) || notes.ValueKind != JsonValueKind.String)
            return null;
        var manifest = JsonSerializer.Deserialize<Manifest>(json, JsonSerializerOptions.Web);
        return Valid(manifest, version) ? manifest : null;
    }

    static string AssetUrl(string version, string file) => $"https://github.com/Gainopia/vector-ai/releases/download/v{version}/{file}";

    static void WriteMarker(string path, string? value)
    {
        if (value is null) { File.Delete(path); return; }
        Directory.CreateDirectory(Root);
        var temporary = path + ".tmp";
        File.WriteAllText(temporary, value, Encoding.UTF8);
        File.Move(temporary, path, true);
    }

    static async Task<byte[]> DownloadAsync(string url, long maxBytes)
    {
        using var response = await Http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead);
        response.EnsureSuccessStatusCode();
        if (response.Content.Headers.ContentLength is long length && length > maxBytes)
            throw new InvalidDataException("The update download exceeds its allowed size.");
        await using var stream = await response.Content.ReadAsStreamAsync();
        using var output = new MemoryStream();
        var buffer = new byte[16384];
        long total = 0;
        int read;
        while ((read = await stream.ReadAsync(buffer)) > 0)
        {
            total += read;
            if (total > maxBytes) throw new InvalidDataException("The update download exceeds its allowed size.");
            output.Write(buffer, 0, read);
        }
        return output.ToArray();
    }

    static void Extract(byte[] bytes, string destination)
    {
        var fullRoot = Path.GetFullPath(destination) + Path.DirectorySeparatorChar;
        long total = 0;
        using var input = new MemoryStream(bytes, false);
        using var archive = new ZipArchive(input, ZipArchiveMode.Read);
        foreach (var entry in archive.Entries)
        {
            if (entry.FullName.Length == 0) continue;
            var normalized = entry.FullName.Replace('\\', '/');
            var pathParts = normalized.TrimEnd('/').Split('/');
            if (normalized.StartsWith('/') || pathParts.Any(part => part is "" or "." or "..") ||
                (entry.ExternalAttributes >> 16 & 0xF000) == 0xA000)
                throw new InvalidDataException("The web bundle contains an unsafe path.");
            var target = Path.GetFullPath(Path.Combine(destination, normalized.Replace('/', Path.DirectorySeparatorChar)));
            if (!target.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("The web bundle contains an unsafe path.");
            if (normalized.EndsWith('/')) { Directory.CreateDirectory(target); continue; }
            if (!WebExtensions.Contains(Path.GetExtension(target)))
                throw new InvalidDataException("The web bundle contains a non-web file.");
            total += entry.Length;
            if (total > MaxArchiveBytes || entry.Length > MaxArchiveBytes)
                throw new InvalidDataException("The web bundle expands beyond its allowed size.");
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            using var source = entry.Open();
            using var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            source.CopyTo(output);
        }
        if (!File.Exists(Path.Combine(destination, "index.html")))
            throw new InvalidDataException("The web bundle does not contain index.html.");
    }
}
