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
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    [STAThread]
    static void Main()
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4)); // per monitor v2
        Application.EnableVisualStyles();
        string port = Environment.GetEnvironmentVariable("OSM_PORT") ?? "7222";
        bool first;
        using (new Mutex(true, "Osmium-" + port, out first))
        {
            if (!first) { FocusExisting(); return; }
            try { Application.Run(new Window(StartServer())); }
            catch (Exception error) { MessageBox.Show(error.Message, "Osmium", MessageBoxButtons.OK, MessageBoxIcon.Error); }
        }
    }

    static void FocusExisting()
    {
        var me = Process.GetCurrentProcess();
        foreach (var other in Process.GetProcessesByName(me.ProcessName))
        {
            if (other.Id == me.Id || other.MainWindowHandle == IntPtr.Zero) continue;
            if (IsIconic(other.MainWindowHandle)) ShowWindow(other.MainWindowHandle, 9);
            SetForegroundWindow(other.MainWindowHandle);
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
            if (line == null || !line.StartsWith("http")) throw new Exception("The osmium server did not start. See " + Path.Combine(root, "log.txt"));
            return line.Split(' ');
        }
    }

    class Window : Form
    {
        readonly WebView2 web = new WebView2();

        public Window(string[] settings)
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
