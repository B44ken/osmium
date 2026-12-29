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
        Expand-Archive "$package.zip" $package; Remove-Item "$package.zip"
    }
    $dlls = "$package\lib\net462\Microsoft.Web.WebView2.Core.dll", "$package\lib\net462\Microsoft.Web.WebView2.WinForms.dll", "$package\runtimes\win-x64\native\WebView2Loader.dll"
    foreach ($dll in $dlls) {
        $signature = Get-AuthenticodeSignature $dll
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { throw "bad signature on $dll" }
        $target = Join-Path $out (Split-Path $dll -Leaf)
        # a running Osmium.exe may have these loaded; the same file is already in place
        if ((Test-Path $target) -and (Get-FileHash $target).Hash -eq (Get-FileHash $dll).Hash) { continue }
        Copy-Item $dll $target -Force
    }

    $exe = "$out\Osmium.exe"; $new = "$out\Osmium.new.exe"; $old = "$out\Osmium.old.exe"
    if (Test-Path $new) { Remove-Item $new -Force }
    $ErrorActionPreference = 'Continue'
    $output = & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 "/out:$new" "/win32icon:$PSScriptRoot\osmium.ico" `
        "/r:$out\Microsoft.Web.WebView2.Core.dll" "/r:$out\Microsoft.Web.WebView2.WinForms.dll" /r:System.Windows.Forms.dll /r:System.Drawing.dll "$PSScriptRoot\Osmium.cs" 2>&1 | Out-String
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($code) { throw "compile failed`n$output" }

    # the running exe can be renamed but not replaced; an .old still in use blocks the swap until a later run
    if (Test-Path $old) { Remove-Item $old -Force -ErrorAction SilentlyContinue }
    try {
        if (Test-Path $exe) { Rename-Item $exe $old -ErrorAction Stop }
        Move-Item $new $exe -Force -ErrorAction Stop
    } catch {
        if (-not (Test-Path $exe) -and (Test-Path $old)) { Rename-Item $old $exe -ErrorAction SilentlyContinue }
    }

    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut("$([Environment]::GetFolderPath('Programs'))\Osmium.lnk")
    $shortcut.TargetPath = "$out\Osmium.exe"; $shortcut.WorkingDirectory = $env:USERPROFILE; $shortcut.Description = 'terminal, editor and agents'; $shortcut.Save()
    "built $out\Osmium.exe"
} catch {
    New-Item -ItemType Directory -Force "$env:USERPROFILE\.osm" | Out-Null
    Add-Content -Path "$env:USERPROFILE\.osm\log.txt" -Value "build failed: $_"
    exit 1
}
