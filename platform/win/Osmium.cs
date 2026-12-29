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
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int process);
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
        // one window per address: a second one wakes the first, and lets it come to the front
        using (var wake = new EventWaitHandle(false, EventResetMode.AutoReset, "Osmium-" + address, out first))
        {
            if (!first) { AllowSetForegroundWindow(-1); wake.Set(); return; }
            try
            {
                string[] settings = url != null
                    ? new string[] { url, (width > 0 ? width : 900).ToString(), (height > 0 ? height : 600).ToString() }
                    : StartServer();
                Application.Run(new Window(settings, address, url == null, wake));
            }
            catch (Exception error) { MessageBox.Show(error.Message, "Osmium", MessageBoxButtons.OK, MessageBoxIcon.Error); }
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

    class Window : Form
    {
        readonly WebView2 web = new WebView2();
        bool told; // the server is already quitting

        public Window(string[] settings, string address, bool local, EventWaitHandle wake)
        {
            var background = Color.FromArgb(0x30, 0x31, 0x33);
            Text = "Osmium";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = background;
            AutoScaleMode = AutoScaleMode.None;
            StartPosition = FormStartPosition.CenterScreen;
            float scale; using (var graphics = CreateGraphics()) scale = graphics.DpiX / 96;
            ClientSize = new Size((int)(int.Parse(settings[1]) * scale), (int)(int.Parse(settings[2]) * scale));
            int dark = 1; DwmSetWindowAttribute(Handle, 20, ref dark, 4);
            var waiting = ThreadPool.RegisterWaitForSingleObject(wake, delegate
            {
                try { BeginInvoke(new Action(delegate { if (WindowState == FormWindowState.Minimized) ShowWindow(Handle, 9); SetForegroundWindow(Handle); })); }
                catch (InvalidOperationException) { } // closing
            }, null, -1, false);
            FormClosed += delegate { waiting.Unregister(null); };
            // alt+f4 and the x quit osmium, as alt+q does. a window on another pc's osmium only closes
            if (local) FormClosed += (sender, e) =>
            {
                if (e.CloseReason == CloseReason.WindowsShutDown) return;
                if (!told) Quit(address);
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
