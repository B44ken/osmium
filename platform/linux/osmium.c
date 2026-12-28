// the linux app: one window around the page, as platform/win/Osmium.cs is on windows. built by build.sh, which defines BUN, OSM and BUN_PATH.
#include <gtk/gtk.h>
#include <webkit/webkit.h>
#include <libsoup/soup.h>
#include <stdlib.h>
#include <string.h>

static GtkWindow *window;
static WebKitWebView *web;
static const char *address;         // set by --url: another computer's osmium, which stays on when its window here closes
static char *home;                  // the page's address
static int width = 900, height = 600;
static gboolean told;               // the server is already quitting
static gboolean held[256];          // keys down, to tell a repeat

// desktop launchers may start apps without bun on PATH, so the build notes where bun and node are
static GSubprocess *osm(GSubprocessFlags flags, const char *command, GFile **files, int count) {
    g_autoptr(GPtrArray) args = g_ptr_array_new_with_free_func(g_free);
    g_ptr_array_add(args, g_strdup(BUN));
    g_ptr_array_add(args, g_strdup(OSM));
    g_ptr_array_add(args, g_strdup(command));
    for (int i = 0; i < count; i++) if (g_file_peek_path(files[i])) g_ptr_array_add(args, g_strdup(g_file_peek_path(files[i])));
    g_ptr_array_add(args, NULL);
    g_autoptr(GSubprocessLauncher) launcher = g_subprocess_launcher_new(flags);
    g_subprocess_launcher_setenv(launcher, "PATH", BUN_PATH, TRUE);
    g_subprocess_launcher_set_cwd(launcher, g_get_home_dir());
    return g_subprocess_launcher_spawnv(launcher, (const char *const *)args->pdata, NULL);
}

// `osm start` makes sure the server is up, then prints: url width height
static gboolean start(void) {
    g_autoptr(GSubprocess) process = osm(G_SUBPROCESS_FLAGS_STDOUT_PIPE, "start", NULL, 0);
    g_autofree char *out = NULL;
    if (!process || !g_subprocess_communicate_utf8(process, NULL, NULL, &out, NULL, NULL) || !g_subprocess_get_successful(process) || !out) return FALSE;
    g_auto(GStrv) lines = g_strsplit(out, "\n", -1);
    for (int i = 0; lines[i]; i++) {
        if (!g_str_has_prefix(lines[i], "http")) continue;
        g_auto(GStrv) parts = g_strsplit(lines[i], " ", -1);
        if (g_strv_length(parts) != 3) continue;
        g_free(home);
        home = g_strdup(parts[0]);
        width = atoi(parts[1]);
        height = atoi(parts[2]);
    }
    return home != NULL;
}

// closing the window stops everything, as alt+q does; the server keeps the tabs for next time
static gboolean closing(GtkWindow *w, gpointer data) {
    if (address || told) return FALSE;
    told = TRUE;
    g_autofree char *url = g_strconcat(home, "quit", NULL);
    g_autoptr(SoupSession) session = soup_session_new_with_options("timeout", 3, "proxy-resolver", NULL, NULL);
    g_autoptr(SoupMessage) message = soup_message_new("POST", url);
    g_autoptr(GBytes) reply = soup_session_send_and_read(session, message, NULL, NULL);
    return FALSE;
}

// a page of another site keeps its keys to itself, so alt's are played to the shell as well
static void forward(GtkEventControllerKey *controller, guint keyval, guint code, GdkModifierType state, gboolean down) {
    static const struct { guint code; const char *name; } keys[] = { // where the key is, not what the layout types
        {64, "AltLeft"}, {108, "AltRight"}, {28, "KeyT"}, {25, "KeyW"}, {27, "KeyR"}, {24, "KeyQ"}, {34, "BracketLeft"}, {35, "BracketRight"}, {21, "Equal"}, {20, "Minus"},
    };
    static guint32 at[G_N_ELEMENTS(held)];
    if (code >= G_N_ELEMENTS(held)) return;
    // webkit sends a press the page did not use round again: the same time, maybe after the release
    guint32 time = gtk_event_controller_get_current_event_time(GTK_EVENT_CONTROLLER(controller));
    if (down && time == at[code]) return;
    if (down) at[code] = time;
    gboolean again = down && held[code];
    held[code] = down;
    const char *name = NULL;
    for (guint i = 0; i < G_N_ELEMENTS(keys); i++) if (keys[i].code == code) name = keys[i].name;
    if (!name || state & GDK_CONTROL_MASK) return;
    gboolean is_alt = g_str_has_prefix(name, "Alt");
    if (is_alt && keyval == GDK_KEY_ISO_Level3_Shift) return;   // altgr types characters
    gboolean alt = is_alt ? down : (state & GDK_ALT_MASK) != 0;
    if (!alt && !is_alt) return;
    g_autofree char *script = g_strdup_printf(
        "(() => {"
        "    const frame = document.activeElement;"
        "    if (frame?.tagName !== 'IFRAME') return;"
        "    try { if (frame.contentWindow.document) return } catch {}"
        "    window.dispatchEvent(new KeyboardEvent('%s', { code: '%s', key: '%s', altKey: %s, repeat: %s }));"
        "})()", down ? "keydown" : "keyup", name, is_alt ? "Alt" : "", alt ? "true" : "false", again ? "true" : "false");
    webkit_web_view_evaluate_javascript(web, script, -1, NULL, NULL, NULL, NULL, NULL);
}
static gboolean pressed(GtkEventControllerKey *c, guint keyval, guint code, GdkModifierType state, gpointer data) {
    // ctrl+shift+c copies, as in any linux terminal; webkit has the other clipboard keys already
    if (state & GDK_CONTROL_MASK && keyval == GDK_KEY_C) {
        webkit_web_view_execute_editing_command(web, WEBKIT_EDITING_COMMAND_COPY);
        return TRUE;
    }
    forward(c, keyval, code, state, TRUE);
    return FALSE;
}
static void released(GtkEventControllerKey *c, guint keyval, guint code, GdkModifierType state, gpointer data) { forward(c, keyval, code, state, FALSE); }

static void browse(const char *uri) {
    if (uri && (g_str_has_prefix(uri, "http://") || g_str_has_prefix(uri, "https://"))) g_app_info_launch_default_for_uri(uri, NULL, NULL);
}

static GtkWidget *opened(WebKitWebView *view, WebKitNavigationAction *action, gpointer data) {
    browse(webkit_uri_request_get_uri(webkit_navigation_action_get_request(action)));
    return NULL;
}

// nothing may take the shell's own page away
static gboolean decide(WebKitWebView *view, WebKitPolicyDecision *decision, WebKitPolicyDecisionType type, gpointer data) {
    if (type != WEBKIT_POLICY_DECISION_TYPE_RESPONSE) return FALSE;
    WebKitResponsePolicyDecision *response = WEBKIT_RESPONSE_POLICY_DECISION(decision);
    if (!webkit_response_policy_decision_is_main_frame_main_resource(response)) return FALSE;
    const char *uri = webkit_uri_request_get_uri(webkit_response_policy_decision_get_request(response));
    g_autofree char *host = NULL, *ours = NULL;
    int port = -1, our_port = -1;
    g_uri_split_network(uri, G_URI_FLAGS_NONE, NULL, &host, &port, NULL);
    g_uri_split_network(home, G_URI_FLAGS_NONE, NULL, &ours, &our_port, NULL);
    if (!g_strcmp0(host, ours) && port == our_port) return FALSE;
    webkit_policy_decision_ignore(decision);
    browse(uri);
    return TRUE;
}

// the page closes itself when the server says it is quitting
static void closed(WebKitWebView *view, gpointer data) { told = TRUE; gtk_window_destroy(window); }
static void crashed(WebKitWebView *view, WebKitWebProcessTerminationReason reason, gpointer data) { webkit_web_view_reload(view); }
static void titled(WebKitWebView *view, GParamSpec *p, gpointer data) {
    const char *title = webkit_web_view_get_title(view);
    if (title && *title) gtk_window_set_title(window, title);
}
static void activity(GtkWindow *w, GParamSpec *p, gpointer data) {
    memset(held, 0, sizeof held);   // a key let go of elsewhere was never seen going up
    if (gtk_window_is_active(w)) gtk_widget_grab_focus(GTK_WIDGET(web));
}

static void create(GtkApplication *app) {
    g_object_set(gtk_settings_get_default(), "gtk-application-prefer-dark-theme", TRUE, NULL);
    window = GTK_WINDOW(gtk_application_window_new(app));
    g_object_add_weak_pointer(G_OBJECT(window), (gpointer *)&window);
    gtk_window_set_title(window, "Osmium");
    gtk_window_set_default_size(window, width, height);

    // the profile lives with the rest of osmium's things; cookies are only kept if asked for
    g_autofree char *data = g_build_filename(g_get_home_dir(), ".osm", "webview", NULL);
    g_autofree char *cache = g_build_filename(data, "cache", NULL);
    g_autofree char *cookies = g_build_filename(data, "cookies.sqlite", NULL);
    g_mkdir_with_parents(data, 0700);
    WebKitNetworkSession *session = webkit_network_session_new(data, cache);
    webkit_cookie_manager_set_persistent_storage(webkit_network_session_get_cookie_manager(session), cookies, WEBKIT_COOKIE_PERSISTENT_STORAGE_SQLITE);
    web = WEBKIT_WEB_VIEW(g_object_new(WEBKIT_TYPE_WEB_VIEW, "network-session", session, NULL));
    g_object_unref(session);

    GdkRGBA background = { 0x30 / 255.0, 0x31 / 255.0, 0x33 / 255.0, 1 };
    webkit_web_view_set_background_color(web, &background);
    g_signal_connect(web, "close", G_CALLBACK(closed), NULL);
    g_signal_connect(web, "create", G_CALLBACK(opened), NULL);
    g_signal_connect(web, "decide-policy", G_CALLBACK(decide), NULL);
    g_signal_connect(web, "web-process-terminated", G_CALLBACK(crashed), NULL);
    g_signal_connect(web, "notify::title", G_CALLBACK(titled), NULL);
    g_signal_connect(window, "close-request", G_CALLBACK(closing), NULL);
    g_signal_connect(window, "notify::is-active", G_CALLBACK(activity), NULL);
    GtkEventController *keys = gtk_event_controller_key_new();
    gtk_event_controller_set_propagation_phase(keys, GTK_PHASE_CAPTURE);
    g_signal_connect(keys, "key-pressed", G_CALLBACK(pressed), NULL);
    g_signal_connect(keys, "key-released", G_CALLBACK(released), NULL);
    gtk_widget_add_controller(GTK_WIDGET(window), keys);

    gtk_window_set_child(window, GTK_WIDGET(web));
    webkit_web_view_load_uri(web, home);
}

static void failed(GtkApplication *app) {
    GtkWindow *alert = GTK_WINDOW(gtk_application_window_new(app));
    gtk_window_set_title(alert, "Osmium");
    g_autofree char *text = g_strdup_printf("The osmium server did not start. See log.txt beside %s", OSM);
    GtkWidget *label = gtk_label_new(text);
    gtk_label_set_wrap(GTK_LABEL(label), TRUE);
    gtk_label_set_selectable(GTK_LABEL(label), TRUE);
    gtk_widget_set_margin_top(label, 24); gtk_widget_set_margin_bottom(label, 24);
    gtk_widget_set_margin_start(label, 24); gtk_widget_set_margin_end(label, 24);
    gtk_window_set_child(alert, label);
    gtk_window_present(alert);
}

// one window: opening the app again brings it to the front
static void present(GtkApplication *app) {
    if (!window) {
        if (address) { g_free(home); home = g_strdup(address); told = TRUE; }
        else { told = FALSE; if (!start()) return failed(app); }
        create(app);
    }
    gtk_window_present(window);
    gtk_widget_grab_focus(GTK_WIDGET(web));
}
static void activate(GtkApplication *app, gpointer data) { present(app); }
static void files(GtkApplication *app, GFile **list, int count, const char *hint, gpointer data) {
    present(app);
    if (!window) return;
    g_autoptr(GSubprocess) process = osm(G_SUBPROCESS_FLAGS_NONE, "edit", list, count);
}

int main(int argc, char **argv) {
    // for build.sh: webkit's sandbox is bubblewrap, and ubuntu lets only programs with an apparmor profile use it
    if (argc > 1 && !strcmp(argv[1], "--sandbox")) {
        if (g_getenv("WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS")) return 0;   // turned off by the user, as in a container
        int status = 1;
        g_spawn_command_line_sync("bwrap --ro-bind / / --unshare-user true", NULL, NULL, &status, NULL);
        return status ? 1 : 0;
    }
    if (argc > 2 && !strcmp(argv[1], "--url")) {
        address = argv[2];
        if (argc > 4) { width = atoi(argv[3]); height = atoi(argv[4]); }
        argc = 1;
    }
    // one app per address: a second server or another computer has a window of its own
    const char *port = g_getenv("OSM_PORT");
    g_autofree char *id = address || (port && strcmp(port, "7222"))
        ? g_strdup_printf("com.brad.osmium.w%08x", g_str_hash(address ? address : port))
        : g_strdup("com.brad.osmium");
    g_set_prgname("com.brad.osmium");   // matches the .desktop file, so docks show its icon
    gtk_window_set_default_icon_name("com.brad.osmium");
    g_autoptr(GtkApplication) app = gtk_application_new(id, G_APPLICATION_HANDLES_OPEN);
    g_signal_connect(app, "activate", G_CALLBACK(activate), NULL);
    g_signal_connect(app, "open", G_CALLBACK(files), NULL);
    return g_application_run(G_APPLICATION(app), argc, argv);
}
