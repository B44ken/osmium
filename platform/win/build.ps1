# builds platform\win\build\Osmium.exe and adds it to the start menu, so windows search finds it
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
$out = "$PSScriptRoot\build"
try {
    New-Item -ItemType Directory -Force $out | Out-Null

    # webview2 bindings, from nuget; the runtime itself is part of windows
    $version = '1.0.2903.40'; $package = "$out\webview2-$version"
    if (-not (Test-Path $package)) {
        Invoke-WebRequest -UseBasicParsing "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg" -OutFile "$package.zip"
        if ((Get-FileHash "$package.zip").Hash -ne 'ef128016dd1e51c59178c827ed5b8aa3322c57afa8675d930f8109505542ad74') { throw 'webview2 is not the one osmium was made with' }
        Expand-Archive "$package.zip" $package; Remove-Item "$package.zip"
    }
    # a running Osmium.exe has these loaded; they change only with $version, and then with the next build
    Copy-Item "$package\lib\net462\*.Core.dll", "$package\lib\net462\*.WinForms.dll", "$package\runtimes\win-x64\native\WebView2Loader.dll" $out -Force -ErrorAction SilentlyContinue

    $exe = "$out\Osmium.exe"; $new = "$out\Osmium.new.exe"; $old = "$out\Osmium.old.exe"
    $output = & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 "/out:$new" "/win32icon:$PSScriptRoot\osmium.ico" `
        "/r:$out\Microsoft.Web.WebView2.Core.dll" "/r:$out\Microsoft.Web.WebView2.WinForms.dll" /r:System.Windows.Forms.dll /r:System.Drawing.dll "$PSScriptRoot\Osmium.cs" | Out-String
    if ($LASTEXITCODE) { throw "compile failed`n$output" }
    # the running exe can be renamed but not replaced. an .old still in use means that this one isn't
    Remove-Item $old -Force -ErrorAction SilentlyContinue
    Move-Item $exe $old -ErrorAction SilentlyContinue
    Move-Item $new $exe -Force

    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut("$([Environment]::GetFolderPath('Programs'))\Osmium.lnk")
    $shortcut.TargetPath = "$out\Osmium.exe"; $shortcut.WorkingDirectory = $env:USERPROFILE; $shortcut.Description = 'terminal, editor and agents'; $shortcut.Save()
    "built $out\Osmium.exe"
} catch {
    New-Item -ItemType Directory -Force "$env:USERPROFILE\.osm" | Out-Null
    Add-Content -Path "$env:USERPROFILE\.osm\log.txt" -Value "build failed: $_"
    exit 1
}
