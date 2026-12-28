// the windows app: one native window around the page. built by build.ps1 with the compiler that ships in windows (c# 5).
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

static class Osmium
{
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int how);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    [STAThread]
    static void Main(string[] args)
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4)); // per monitor v2
        Application.EnableVisualStyles();
        string port = Environment.GetEnvironmentVariable("OSM_PORT") ?? "7222";
        string url = null; int width = 0, height = 0; bool background = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--background") background = true;
            else if (args[i] == "--url" && i + 1 < args.Length)
            {
                url = args[++i];
                if (i + 2 < args.Length) { int.TryParse(args[i + 1], out width); int.TryParse(args[i + 2], out height); i += 2; }
            }
        }
        if (background)
        {
            // start at login: make sure the server is up, then leave without a window or a console
            try { StartServer(); } catch { }
            return;
        }
        string address = url ?? "http://localhost:" + port + "/";
        bool first;
        using (new Mutex(true, "Osmium-" + address, out first))
        {
            if (!first) { FocusExisting(address); return; }
            try
            {
                string[] settings = url != null
                    ? new string[] { url, (width > 0 ? width : 900).ToString(), (height > 0 ? height : 600).ToString() }
                    : StartServer();
                Application.Run(new Window(settings, address, url == null));
            }
            catch (Exception error) { MessageBox.Show(error.Message, "Osmium", MessageBoxButtons.OK, MessageBoxIcon.Error); }
        }
    }

    // one small file per address remembers the window that holds its mutex
    static string Key(string address)
    {
        uint hash = 2166136261;
        foreach (char c in address) { hash ^= c; hash *= 16777619; }
        return Path.Combine(Path.GetTempPath(), "osmium-" + hash.ToString("x8") + ".hwnd");
    }

    static void FocusExisting(string address)
    {
        for (int attempt = 0; attempt < 40; attempt++)
        {
            try
            {
                string file = Key(address);
                if (File.Exists(file))
                {
                    long raw = long.Parse(File.ReadAllText(file).Trim());
                    IntPtr window = new IntPtr(raw);
                    if (window != IntPtr.Zero)
                    {
                        if (IsIconic(window)) ShowWindow(window, 9);
                        SetForegroundWindow(window);
                        return;
                    }
                }
            }
            catch { }
            Thread.Sleep(50);
        }
    }

    // `osm start` makes sure the server is up, then prints: url width height
    static string[] StartServer()
    {
        string root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "..", ".."));
        var start = new ProcessStartInfo("cmd.exe", "/d /c \"\"" + Path.Combine(root, "osm.cmd") + "\" start\"")
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
            WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        };
        using (var process = Process.Start(start))
        {
            string line = process.StandardOutput.ReadLine();
            if (line == null || !line.StartsWith("http")) throw new Exception("The osmium server did not start. See " + Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".osm", "log.txt"));
            return line.Split(' ');
        }
    }

    static void Quit(string address)
    {
        try
        {
            var request = (HttpWebRequest)WebRequest.Create(address.Replace("localhost", "127.0.0.1") + "quit");
            request.Method = "POST"; request.ContentLength = 0; request.Proxy = null; request.Timeout = 3000;
            request.GetResponse().Close();
        }
        catch { } // already gone
    }

    // a changed window is built on the way out, so the next open has it
    static void Rebuild()
    {
        try
        {
            string win = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..")), script = Path.Combine(win, "build.ps1");
            DateTime built = File.GetLastWriteTimeUtc(Path.Combine(win, "build", "Osmium.exe"));
            if (File.GetLastWriteTimeUtc(Path.Combine(win, "Osmium.cs")) <= built && File.GetLastWriteTimeUtc(script) <= built) return;
            Process.Start(new ProcessStartInfo("powershell.exe", "-NoProfile -ExecutionPolicy Bypass -File \"" + script + "\"") { UseShellExecute = false, CreateNoWindow = true });
        }
        catch { }
    }

    class Window : Form
    {
        readonly WebView2 web = new WebView2();
        readonly string file;
        bool told; // the server is already quitting

        public Window(string[] settings, string address, bool local)
        {
            file = Key(address);
            var background = Color.FromArgb(0x30, 0x31, 0x33);
            Text = "Osmium";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = background;
            AutoScaleMode = AutoScaleMode.None;
            StartPosition = FormStartPosition.CenterScreen;
            float scale; using (var graphics = CreateGraphics()) scale = graphics.DpiX / 96;
            ClientSize = new Size((int)(int.Parse(settings[1]) * scale), (int)(int.Parse(settings[2]) * scale));
            int dark = 1; DwmSetWindowAttribute(Handle, 20, ref dark, 4);
            try { File.WriteAllText(file, Handle.ToInt64().ToString()); } catch { }   // handle made above
            FormClosed += delegate { try { if (File.Exists(file)) File.Delete(file); } catch { } };
            // alt+f4 and the x quit osmium, as alt+q does. a window on another pc's osmium only closes
            if (local) FormClosed += (sender, e) =>
            {
                if (e.CloseReason == CloseReason.WindowsShutDown) return;
                if (!told) Quit(address);
                Rebuild();
            };
            web.Dock = DockStyle.Fill;
            web.DefaultBackgroundColor = background;
            Controls.Add(web);
            Load += async delegate
            {
                try
                {
                    string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".osm", "webview");
                    await web.EnsureCoreWebView2Async(await CoreWebView2Environment.CreateAsync(null, data, null));
                    var core = web.CoreWebView2;
                    core.Settings.AreBrowserAcceleratorKeysEnabled = false; // ctrl+r, ctrl+f and friends belong to the terminal
                    core.Settings.IsStatusBarEnabled = false;
                    core.DocumentTitleChanged += delegate { Text = core.DocumentTitle; };
                    // the page calls window.close() when the server says it is quitting; leave no reconnect behind
                    core.WindowCloseRequested += delegate { told = true; Close(); };
                    core.NewWindowRequested += (sender, e) =>
                    {
                        e.Handled = true;
                        Uri uri;
                        if (Uri.TryCreate(e.Uri, UriKind.Absolute, out uri) && (uri.Scheme == "http" || uri.Scheme == "https"))
                            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
                    };
                    core.Navigate(settings[0]);
                    web.Focus();
                }
                catch (Exception error) { MessageBox.Show(this, error.Message, "Osmium"); Close(); }
            };
            Activated += delegate { web.Focus(); };
        }
    }
}
