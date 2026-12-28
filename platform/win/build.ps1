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

    # icon: osmium's tile from the periodic table
    Add-Type -AssemblyName System.Drawing
    $images = foreach ($size in 16, 32, 48, 256) {
        $bitmap = New-Object Drawing.Bitmap $size, $size; $g = [Drawing.Graphics]::FromImage($bitmap)
        $g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'AntiAliasGridFit'
        $r = [single]($size * .4); $e = [single]($size - 1); $path = New-Object Drawing.Drawing2D.GraphicsPath
        $path.AddArc(0, 0, $r, $r, 180, 90); $path.AddArc($e - $r, 0, $r, $r, 270, 90); $path.AddArc($e - $r, $e - $r, $r, $r, 0, 90); $path.AddArc(0, $e - $r, $r, $r, 90, 90); $path.CloseFigure()
        $g.FillPath((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(40, 44, 52))), $path)
        $font = New-Object Drawing.Font 'Segoe UI Semibold', ([single]($size * .5)), ([Drawing.FontStyle]::Regular), ([Drawing.GraphicsUnit]::Pixel)
        $format = New-Object Drawing.StringFormat; $format.Alignment = 'Center'; $format.LineAlignment = 'Center'; $format.FormatFlags = 'NoWrap, NoClip'
        $g.DrawString('Os', $font, (New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(97, 175, 239))), (New-Object Drawing.RectangleF 0, 0, $size, $size), $format)
        $stream = New-Object IO.MemoryStream; $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bitmap.Dispose()
        , @($size, $stream.ToArray())
    }
    $ico = New-Object IO.MemoryStream; $w = New-Object IO.BinaryWriter $ico
    $w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$images.Count); $offset = 6 + 16 * $images.Count
    foreach ($i in $images) { $b = [byte]($i[0] % 256); $w.Write($b); $w.Write($b); $w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]32); $w.Write([uint32]$i[1].Length); $w.Write([uint32]$offset); $offset += $i[1].Length }
    foreach ($i in $images) { $w.Write([byte[]]$i[1]) }
    [IO.File]::WriteAllBytes("$out\osmium.ico", $ico.ToArray())

    $exe = "$out\Osmium.exe"; $new = "$out\Osmium.new.exe"; $old = "$out\Osmium.old.exe"
    if (Test-Path $new) { Remove-Item $new -Force }
    $ErrorActionPreference = 'Continue'
    $output = & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 "/out:$new" "/win32icon:$out\osmium.ico" `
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
