// the linux app: one window around the page, as platform/win/Osmium.cs is on windows. built by build.sh.
#include <gtk/gtk.h>
#include <webkit/webkit.h>
#include <stdlib.h>
#include <string.h>

static GtkWindow *window;
static WebKitWebView *web;
static gboolean remote;             // set by --url: another computer's osmium, which stays on when its window here closes
static char *home = "http://localhost/";   // the page's address, once it is known
static int width = 900, height = 600;
static gboolean told;               // the server is already quitting

// osm is beside this program: the whole of osmium in a release, else a script build.sh wrote that runs the source
static GSubprocess *osm(GSubprocessFlags flags, const char *command, GFile **files, int count) {
    g_autoptr(GPtrArray) args = g_ptr_array_new_with_free_func(g_free);
    g_autofree char *self = g_file_read_link("/proc/self/exe", NULL), *folder = g_path_get_dirname(self ? self : ".");
    g_ptr_array_add(args, g_build_filename(folder, "osm", NULL));
    g_ptr_array_add(args, g_strdup(command));
    for (int i = 0; i < count; i++) if (g_file_peek_path(files[i])) g_ptr_array_add(args, g_strdup(g_file_peek_path(files[i])));
    g_ptr_array_add(args, NULL);
    g_autoptr(GSubprocessLauncher) launcher = g_subprocess_launcher_new(flags);
    g_subprocess_launcher_set_cwd(launcher, g_get_home_dir());
    return g_subprocess_launcher_spawnv(launcher, (const char *const *)args->pdata, NULL);
}

// `osm start` makes sure the server is up, then prints: url width height
static gboolean start(void) {
    g_autoptr(GSubprocess) process = osm(G_SUBPROCESS_FLAGS_STDOUT_PIPE, "start", NULL, 0);
    g_autofree char *out = NULL;
    if (!process || !g_subprocess_communicate_utf8(process, NULL, NULL, &out, NULL, NULL) || !out) return FALSE;
    return sscanf(out, "%ms %d %d", &home, &width, &height) == 3;
}

// closing the window stops everything, as alt+q does; the server keeps the tabs for next time
static gboolean closing(GtkWindow *w, gpointer data) {
    g_autoptr(GSubprocess) process = told ? NULL : osm(G_SUBPROCESS_FLAGS_NONE, "close", NULL, 0);
    if (process) g_subprocess_wait(process, NULL, NULL);
    return FALSE;
}

// a page of another site keeps its keys to itself, so this runs in each and passes alt's on to the shell. it is in a world
// of its own, so that a page can't pass on keys nobody pressed
static const char *listener =
    "for (const type of ['keydown', 'keyup']) addEventListener(type, ({ isTrusted, code, key, altKey, ctrlKey, repeat }) => {"
    "    if (isTrusted && (altKey || key === 'Alt') && !ctrlKey) webkit.messageHandlers.key.postMessage(JSON.stringify({ type, code, key, altKey, repeat }))"
    "}, true);"
    // ctrl+shift+c copies, as in any linux terminal; webkit has the other clipboard keys already
    "addEventListener('keydown', event => {"
    "    if (!event.isTrusted || !event.ctrlKey || event.key !== 'C') return;"
    "    event.preventDefault(); event.stopImmediatePropagation(); document.execCommand('copy');"
    "}, true)";
static void passed(WebKitUserContentManager *content, JSCValue *event, gpointer data) {
    g_autofree char *json = jsc_value_to_string(event), *script = g_strdup_printf("window.osmKey?.(%s)", json);
    webkit_web_view_evaluate_javascript(web, script, -1, NULL, NULL, NULL, NULL, NULL);
}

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
    g_autofree char *ours = g_uri_resolve_relative(home, "/", G_URI_FLAGS_NONE, NULL);
    if (ours && g_str_has_prefix(uri, ours)) return FALSE;
    webkit_policy_decision_ignore(decision);
    browse(uri);
    return TRUE;
}

// the page closes itself when the server says it is quitting
static void closed(WebKitWebView *view, gpointer data) { told = TRUE; gtk_window_destroy(window); }
static void crashed(WebKitWebView *view, WebKitWebProcessTerminationReason reason, gpointer data) { webkit_web_view_reload(view); }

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
    g_autoptr(WebKitNetworkSession) session = webkit_network_session_new(data, cache);
    webkit_cookie_manager_set_persistent_storage(webkit_network_session_get_cookie_manager(session), cookies, WEBKIT_COOKIE_PERSISTENT_STORAGE_SQLITE);
    web = WEBKIT_WEB_VIEW(g_object_new(WEBKIT_TYPE_WEB_VIEW, "network-session", session, NULL));

    GdkRGBA background = { 0x30 / 255.0, 0x31 / 255.0, 0x33 / 255.0, 1 };
    webkit_web_view_set_background_color(web, &background);
    g_signal_connect(web, "close", G_CALLBACK(closed), NULL);
    g_signal_connect(web, "create", G_CALLBACK(opened), NULL);
    g_signal_connect(web, "decide-policy", G_CALLBACK(decide), NULL);
    g_signal_connect(web, "web-process-terminated", G_CALLBACK(crashed), NULL);
    g_object_bind_property(web, "title", window, "title", G_BINDING_DEFAULT);
    g_signal_connect(window, "close-request", G_CALLBACK(closing), NULL);
    WebKitUserContentManager *content = webkit_web_view_get_user_content_manager(web);
    webkit_user_content_manager_add_script(content, webkit_user_script_new_for_world(listener,
        WEBKIT_USER_CONTENT_INJECT_ALL_FRAMES, WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, "osmium", NULL, NULL));
    g_signal_connect(content, "script-message-received::key", G_CALLBACK(passed), NULL);
    webkit_user_content_manager_register_script_message_handler(content, "key", "osmium");
    gtk_window_set_child(window, GTK_WIDGET(web));
}

// one window: opening the app again brings it to the front
static void present(GtkApplication *app, gpointer data) {
    if (!window) {
        gboolean ok = remote || start();
        told = remote || !ok;
        create(app);
        if (ok) webkit_web_view_load_uri(web, home);
        else webkit_web_view_load_html(web, "<title>Osmium</title><body style='color: white'>The osmium server did not start. See ~/.osm/log.txt", home);
    }
    gtk_window_present(window);
    gtk_widget_grab_focus(GTK_WIDGET(web));
}
static void files(GtkApplication *app, GFile **list, int count, const char *hint, gpointer data) {
    present(app, NULL);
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
        remote = TRUE;
        home = argv[2];
        if (argc > 4) { width = atoi(argv[3]); height = atoi(argv[4]); }
        argc = 1;
    }
    // one app per address: a second server or another computer has a window of its own
    const char *port = g_getenv("OSM_PORT");
    g_autofree char *id = remote || (port && strcmp(port, "7222"))
        ? g_strdup_printf("com.brad.osmium.w%08x", g_str_hash(remote ? home : port))
        : g_strdup("com.brad.osmium");
    g_set_prgname("com.brad.osmium");   // matches the .desktop file, so docks show its icon
    gtk_window_set_default_icon_name("com.brad.osmium");
    g_autoptr(GtkApplication) app = gtk_application_new(id, G_APPLICATION_HANDLES_OPEN);
    g_signal_connect(app, "activate", G_CALLBACK(present), NULL);
    g_signal_connect(app, "open", G_CALLBACK(files), NULL);
    return g_application_run(G_APPLICATION(app), argc, argv);
}
