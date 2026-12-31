using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Microsoft.Win32;

// Serves the UI on localhost, shows it in an Edge app window, and exits with that window.
static class Program
{
    const string Origin = "http://localhost:47813/"; // fixed: saved profiles belong to the origin
    static readonly string DataRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "vector-ai");
    static string Profile = Path.Combine(DataRoot, "window");
    static readonly string[] LegacyProfiles =
    [
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "vector.ai", "window"),
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "FURY Vector", "window"),
    ];
    static readonly string Token = Convert.ToHexString(RandomNumberGenerator.GetBytes(24));
    static readonly string[] Images = [".png", ".jpg", ".jpeg", ".bmp", ".gif", ".webp", ".avif", ".svg", ".tif", ".tiff", ".ico", ".psd", ".jxr", ".wdp", ".heic"];
    static readonly string[] Outputs = [".svg", ".pdf", ".eps", ".ai", ".dxf", ".emf", ".png", ".jpg"];

    [STAThread]
    static void Main(string[] args)
    {
        var url = Origin + (args.Length > 0 && File.Exists(args[0]) ? "?f=" + Uri.EscapeDataString(Path.GetFullPath(args[0])) : "");
        using var mutex = new Mutex(true, "FuryVector.Server", out var first);
        if (!first) { OpenWindow(url)?.Dispose(); return; }
        MigrateProfile();
        UpdateBundle.RecoverPending();

        var listener = new HttpListener();
        listener.Prefixes.Add(Origin);
        try { listener.Start(); }
        catch (HttpListenerException e) { MessageBox.Show($"vector-ai could not start its local server.\n{e.Message}", "vector-ai"); return; }
        _ = Accept(listener);
        _ = Task.Run(CleanTemp);

        if (args.Contains("--serve")) { Thread.Sleep(Timeout.Infinite); return; }
        using var window = OpenWindow(url);
        if (window is null) { MessageBox.Show("Microsoft Edge or Google Chrome is required.", "vector-ai"); return; }
        window.WaitForExit();
        // The browser may restart itself or hand the window to another process, so its first process ending does not mean the window closed.
        for (var quiet = 0; quiet < 10; quiet = WindowOpen() ? 0 : quiet + 1) Thread.Sleep(1000);
    }

    static void MigrateProfile()
    {
        if (Directory.Exists(Profile)) return;
        foreach (var legacy in LegacyProfiles)
        {
            if (!Directory.Exists(legacy)) continue;
            try
            {
                Directory.CreateDirectory(DataRoot);
                Directory.Move(legacy, Profile);
                return;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                Profile = legacy;
                MessageBox.Show("vector-ai could not move the saved browser profile, so it will continue using the existing profile folder.", "vector-ai");
                return;
            }
        }
    }

    // Edge and Chrome hold this file open for as long as the profile is in use.
    static bool WindowOpen()
    {
        try { using var f = File.Open(Path.Combine(Profile, "lockfile"), FileMode.Open, FileAccess.ReadWrite, FileShare.None); return false; }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { return false; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return true; }
    }

    // Copies made by "open in default program". A week's grace, since they may hold edits made there.
    static void CleanTemp()
    {
        var temp = new DirectoryInfo(Path.GetTempPath());
        foreach (var pattern in new[] { "vector-ai-*", "FuryVector-*" })
            foreach (var dir in temp.GetDirectories(pattern))
                try
                {
                    if (dir.GetFiles().Append<FileSystemInfo>(dir).All(f => f.LastWriteTimeUtc < DateTime.UtcNow.AddDays(-7))) dir.Delete(true);
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { } // still open elsewhere
    }

    static Process? OpenWindow(string url)
    {
        var browser = new[] { "msedge.exe", "chrome.exe" }
            .Select(n => Registry.GetValue($@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{n}", "", null) as string)
            .FirstOrDefault(File.Exists);
        if (browser is null) return null;
        return Process.Start(new ProcessStartInfo(browser)
        {
            ArgumentList = { "--app=" + url, "--user-data-dir=" + Profile, "--no-first-run", "--disable-sync", "--no-default-browser-check", "--disable-background-mode", "--disable-extensions", "--autoplay-policy=no-user-gesture-required", "--window-size=1440,900" },
        });
    }

    static async Task Accept(HttpListener listener)
    {
        while (true) { var c = await listener.GetContextAsync(); _ = Task.Run(() => Handle(c)); }
    }

    static async Task Handle(HttpListenerContext c)
    {
        try
        {
            // The listener is reachable from the network, whatever host name the request claims.
            if (!IPAddress.IsLoopback(c.Request.RemoteEndPoint.Address)) { c.Response.StatusCode = 403; return; }
            var path = c.Request.Url!.AbsolutePath;
            if (path.StartsWith("/api/"))
            {
                // The token is only readable by our own page, so other sites cannot call these.
                if (c.Request.Headers["X-Token"] != Token) { c.Response.StatusCode = 403; return; }
                await Api(path, c);
            }
            else await Static(path, c.Response);
        }
        catch (Exception e) when (e is IOException or NotSupportedException or FileFormatException or JsonException or ArgumentException or UnauthorizedAccessException or System.ComponentModel.Win32Exception or System.Runtime.InteropServices.COMException or HttpListenerException or HttpRequestException or TaskCanceledException)
        {
            try { c.Response.StatusCode = 422; await Send(c.Response, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes(e.Message)); }
            catch (Exception x) when (x is HttpListenerException or InvalidOperationException) { } // the window is gone or the reply already started
        }
        finally { try { c.Response.Close(); } catch (Exception x) when (x is HttpListenerException or InvalidOperationException) { } }
    }

    static async Task Api(string path, HttpListenerContext c)
    {
        var name = c.Request.QueryString["name"] ?? "";
        var ext = Path.GetExtension(name).ToLowerInvariant();
        switch (path)
        {
            // An image dropped on the program icon. Drive paths only: a link could name a network share to steal the Windows login.
            case "/api/file" when Images.Contains(ext) && Path.GetFullPath(name) is [_, ':', ..]:
                await Send(c.Response, "application/octet-stream", await File.ReadAllBytesAsync(name));
                break;
            case "/api/decode": // TIFF and other formats the browser cannot read
                using (var input = new MemoryStream())
                {
                    await c.Request.InputStream.CopyToAsync(input);
                    input.Position = 0;
                    var frame = BitmapDecoder.Create(input, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad).Frames[0];
                    var png = new PngBitmapEncoder { Frames = { BitmapFrame.Create(new FormatConvertedBitmap(frame, System.Windows.Media.PixelFormats.Bgra32, null, 0)) } };
                    using var output = new MemoryStream();
                    png.Save(output);
                    await Send(c.Response, "image/png", output.ToArray());
                }
                break;
            case "/api/open" when Outputs.Contains(ext): // open the result in its default program
                var dir = Directory.CreateTempSubdirectory("vector-ai-").FullName;
                var file = Path.Combine(dir, Path.GetFileName(name));
                await using (var target = File.Create(file)) await c.Request.InputStream.CopyToAsync(target);
                Process.Start(new ProcessStartInfo(file) { UseShellExecute = true })?.Dispose();
                break;
            case "/api/download": // in the user's own browser, so the setup can close this window
                Process.Start(new ProcessStartInfo("https://github.com/Gainopia/vector-ai/releases/latest") { UseShellExecute = true })?.Dispose();
                break;
            case "/api/update/check":
                await SendJson(c.Response, await UpdateBundle.CheckAsync());
                break;
            case "/api/update/install":
                await UpdateBundle.InstallAsync();
                await SendJson(c.Response, new { ok = true });
                break;
            case "/api/update/ready":
                UpdateBundle.MarkReady();
                await SendJson(c.Response, new { ok = true });
                break;
            case "/api/update/pending":
                await SendJson(c.Response, new { pending = UpdateBundle.HasPending });
                break;
            case "/api/update/fail":
                await SendJson(c.Response, new { ok = true, rolledBack = UpdateBundle.Rollback() });
                break;
            case "/api/update/reset":
                UpdateBundle.Reset();
                await SendJson(c.Response, new { ok = true });
                break;
            case "/api/fonts":
                await SendJson(c.Response, Fonts.SystemFontFamilies.Select(f => f.Source).Order());
                break;
            case "/api/text": // letters as outlines, 100 pixels tall
                await SendJson(c.Response, Outline(await JsonSerializer.DeserializeAsync<Words>(c.Request.InputStream, JsonSerializerOptions.Web) ?? throw new ArgumentException("no text")));
                break;
            default:
                c.Response.StatusCode = 404;
                break;
        }
    }

    record Words(string S, string Font, bool Bold);
    record Loop(double[] Start, List<double[]> Segs);

    // Right-to-left text starts at x = 0 and grows to the left.
    static List<Loop> Outline(Words w)
    {
        if (w.S.Length > 2000) throw new ArgumentException("The text is too long.");
        var rtl = Regex.IsMatch(w.S, @"^[^\p{L}]*[\p{IsArabic}\p{IsHebrew}\uFB50-\uFEFF]");
        var face = new Typeface(new FontFamily(w.Font), FontStyles.Normal, w.Bold ? FontWeights.Bold : FontWeights.Normal, FontStretches.Normal);
        var text = new FormattedText(w.S, CultureInfo.InvariantCulture, rtl ? FlowDirection.RightToLeft : FlowDirection.LeftToRight, face, 100, Brushes.Black, 1);
        // Outlined: joined Arabic letters overlap, and the overlap must not become a hole.
        var shape = text.BuildGeometry(new Point(0, 0)).GetOutlinedPathGeometry(0.02, ToleranceType.Absolute);
        double[] P(params Point[] p) => [.. p.SelectMany(q => new[] { Math.Round(q.X, 4), Math.Round(q.Y, 4) })];
        return [.. shape.Figures.Select(f =>
        {
            var segs = new List<double[]>();
            var last = f.StartPoint;
            foreach (var s in f.Segments)
                switch (s)
                {
                    case LineSegment l: segs.Add(P(last = l.Point)); break;
                    case PolyLineSegment l: foreach (var q in l.Points) segs.Add(P(last = q)); break;
                    case BezierSegment b: segs.Add(P(b.Point1, b.Point2, last = b.Point3)); break;
                    case PolyBezierSegment b: for (var i = 0; i + 2 < b.Points.Count; i += 3) segs.Add(P(b.Points[i], b.Points[i + 1], last = b.Points[i + 2])); break;
                    case QuadraticBezierSegment b: Quad(b.Point1, b.Point2); break;
                    case PolyQuadraticBezierSegment b: for (var i = 0; i + 1 < b.Points.Count; i += 2) Quad(b.Points[i], b.Points[i + 1]); break;
                }
            void Quad(Point c, Point end) { segs.Add(P(last + (c - last) * 2 / 3, end + (c - end) * 2 / 3, end)); last = end; }
            return new Loop(P(f.StartPoint), segs);
        }).Where(l => l.Segs.Count > 0)];
    }

    static Task SendJson(HttpListenerResponse r, object data) => Send(r, "application/json", JsonSerializer.SerializeToUtf8Bytes(data, JsonSerializerOptions.Web));

    static async Task Static(string path, HttpListenerResponse r)
    {
        var relative = path == "/" ? "index.html" : path.TrimStart('/');
        var root = UpdateBundle.ActiveRoot;
        var file = Path.GetFullPath(Path.Combine(root, relative));
        if (!file.StartsWith(root, StringComparison.OrdinalIgnoreCase)) { r.StatusCode = 404; return; }
        if (!File.Exists(file) && root != UpdateBundle.BundledRoot)
        {
            root = UpdateBundle.BundledRoot;
            file = Path.GetFullPath(Path.Combine(root, relative));
        }
        if (!file.StartsWith(root, StringComparison.OrdinalIgnoreCase) || !File.Exists(file)) { r.StatusCode = 404; return; }
        var type = Path.GetExtension(file) switch { ".html" => "text/html", ".js" => "text/javascript", ".css" => "text/css", ".svg" => "image/svg+xml", ".webmanifest" => "application/manifest+json", ".json" => "application/json", ".png" => "image/png", _ => "application/octet-stream" };
        byte[] data;
        try { data = await File.ReadAllBytesAsync(file); }
        catch (Exception e) when (root != UpdateBundle.BundledRoot && e is IOException or UnauthorizedAccessException)
        {
            root = UpdateBundle.BundledRoot;
            file = Path.GetFullPath(Path.Combine(root, relative));
            if (!file.StartsWith(root, StringComparison.OrdinalIgnoreCase) || !File.Exists(file)) { r.StatusCode = 404; return; }
            data = await File.ReadAllBytesAsync(file);
        }
        if (type == "text/html") data = Encoding.UTF8.GetBytes(Encoding.UTF8.GetString(data).Replace("__TOKEN__", Token).Replace("__VERSION__", UpdateBundle.ActiveVersion));
        if (file.EndsWith("sw.js", StringComparison.OrdinalIgnoreCase))
            data = Encoding.UTF8.GetBytes(Encoding.UTF8.GetString(data).Replace("__VERSION__", UpdateBundle.ActiveVersion));
        r.Headers["Cache-Control"] = "no-store";
        r.Headers["X-Frame-Options"] = "DENY";
        await Send(r, type + "; charset=utf-8", data);
    }

    static async Task Send(HttpListenerResponse r, string type, byte[] data)
    {
        r.ContentType = type;
        r.ContentLength64 = data.Length;
        await r.OutputStream.WriteAsync(data);
    }
}
