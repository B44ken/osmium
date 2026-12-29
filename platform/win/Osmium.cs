// the windows app: one native window around the page. built by build.ps1 with the compiler that ships in windows (c# 5).
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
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

    static readonly string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    [STAThread]
    static void Main(string[] args)
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4)); // per monitor v2
        Application.EnableVisualStyles();
        // start at login: make sure the server is up, then leave without a window or a console
        if (args.Length > 0 && args[0] == "--background") { Osm("start"); return; }
        // --url URL WIDTH HEIGHT is another computer's osmium, which stays on when its window here closes
        bool local = args.Length < 4 || args[0] != "--url";
        string address = local ? "http://localhost:" + (Environment.GetEnvironmentVariable("OSM_PORT") ?? "7222") + "/" : args[1];
        bool first;
        // one window per address: a second one wakes the first, and lets it come to the front
        using (var wake = new EventWaitHandle(false, EventResetMode.AutoReset, "Osmium-" + address, out first))
        {
            if (!first) { AllowSetForegroundWindow(-1); wake.Set(); return; }
            try { Application.Run(new Window(local ? Start() : new[] { args[1], args[2], args[3] }, local, wake)); }
            catch (Exception error) { MessageBox.Show(error.Message, "Osmium", MessageBoxButtons.OK, MessageBoxIcon.Error); }
        }
    }

    // runs osm, and waits for the first line it prints
    static string Osm(string command)
    {
        string root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "..", ".."));
        var start = new ProcessStartInfo("cmd.exe", "/d /c \"\"" + Path.Combine(root, "osm.cmd") + "\" " + command + "\"")
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, WorkingDirectory = home,
        };
        using (var process = Process.Start(start)) return process.StandardOutput.ReadLine() ?? "";
    }

    // makes sure the server is up. osm then prints: url width height
    static string[] Start()
    {
        string page = Osm("start");
        if (!page.StartsWith("http")) throw new Exception("The osmium server did not start. See " + Path.Combine(home, ".osm", "log.txt"));
        return page.Split(' ');
    }

    class Window : Form
    {
        readonly WebView2 web = new WebView2();
        bool told; // the server is already quitting

        public Window(string[] page, bool local, EventWaitHandle wake)
        {
            var background = Color.FromArgb(0x30, 0x31, 0x33);
            Text = "Osmium";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = background;
            AutoScaleMode = AutoScaleMode.None;
            StartPosition = FormStartPosition.CenterScreen;
            float scale; using (var graphics = CreateGraphics()) scale = graphics.DpiX / 96;
            ClientSize = new Size((int)(int.Parse(page[1]) * scale), (int)(int.Parse(page[2]) * scale));
            int dark = 1; DwmSetWindowAttribute(Handle, 20, ref dark, 4);
            var waiting = ThreadPool.RegisterWaitForSingleObject(wake, delegate
            {
                try { BeginInvoke(new Action(delegate { if (WindowState == FormWindowState.Minimized) ShowWindow(Handle, 9); SetForegroundWindow(Handle); })); }
                catch (InvalidOperationException) { } // closing
            }, null, -1, false);
            // alt+f4 and the x quit osmium, as alt+q does
            FormClosed += (sender, e) =>
            {
                waiting.Unregister(null);
                if (local && !told && e.CloseReason != CloseReason.WindowsShutDown) Osm("close");
            };
            web.Dock = DockStyle.Fill;
            web.DefaultBackgroundColor = background;
            Controls.Add(web);
            Load += async delegate
            {
                try
                {
                    await web.EnsureCoreWebView2Async(await CoreWebView2Environment.CreateAsync(null, Path.Combine(home, ".osm", "webview"), null));
                    var core = web.CoreWebView2;
                    core.Settings.AreBrowserAcceleratorKeysEnabled = false; // ctrl+r, ctrl+f and friends belong to the terminal
                    core.Settings.IsStatusBarEnabled = false;
                    core.DocumentTitleChanged += delegate { Text = core.DocumentTitle; };
                    // the page calls window.close() when the server says it is quitting; leave no reconnect behind
                    core.WindowCloseRequested += delegate { told = true; Close(); };
                    core.NewWindowRequested += (sender, e) =>
                    {
                        e.Handled = true;
                        if (e.Uri.StartsWith("http://") || e.Uri.StartsWith("https://")) Process.Start(e.Uri);
                    };
                    core.Navigate(page[0]);
                    web.Focus();
                }
                catch (Exception error) { MessageBox.Show(this, error.Message, "Osmium"); Close(); }
            };
            Activated += delegate { web.Focus(); };
        }
    }
}
