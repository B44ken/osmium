# installs or updates osmium on windows: irm https://osm.boratto.ca/install.ps1 | iex
# $env:OSM_DIR picks the folder for the code. no admin, and safe to run again.

# all in a function, called by the last line, so a download that is cut off runs nothing.
# it throws rather than exits, because an exit would close the window it was pasted into
function Install-Osmium {
    $ErrorActionPreference = 'Stop'
    $repo = 'https://github.com/B44ken/osmium.git'
    function Has($name) { [bool](Get-Command $name -CommandType Application -ErrorAction SilentlyContinue) }
    function Check($what) { if ($LASTEXITCODE) { throw $what } }

    # look at everything first, so a missing tool leaves nothing half done
    if ($env:OS -ne 'Windows_NT') { throw 'this script is for windows. for a mac, see https://osm.boratto.ca' }
    if (-not [Environment]::Is64BitOperatingSystem) { throw 'osmium needs 64-bit windows.' }
    if (-not (Has git)) { throw 'osmium needs git. run this, open a new terminal, then try again: winget install Git.Git' }
    $node = if (Has node) { [int](& node -p 'process.versions.node.split(String.fromCharCode(46))[0]') } else { 0 }
    if ($node -lt 22) { throw 'osmium needs node 22 or newer. run this, open a new terminal, then try again: winget install OpenJS.NodeJS.LTS' }

    # an osm that is already here: ours says where the code is, and anyone else's is left alone
    $dir = $env:OSM_DIR
    $old = Get-Command osm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($old) {
        $at = Split-Path $old.Source
        if (-not (Test-Path "$at\core\cmd\osm.ts")) { throw "there is already another osm at $($old.Source). remove it or take it off your PATH, then try again." }
        if (-not $dir) { $dir = $at }
        elseif ([IO.Path]::GetFullPath($dir).TrimEnd('\') -ne $at.TrimEnd('\')) { throw "osmium is already installed in $at. take that folder off your PATH to install it somewhere else." }
    }
    if (-not $dir) { $dir = "$env:LOCALAPPDATA\osmium" }
    $dir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($dir).TrimEnd('\')

    if (-not (Has bun)) {
        $home_ = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { "$env:USERPROFILE\.bun" }
        if (-not (Test-Path "$home_\bin\bun.exe")) {
            "osmium runs on bun, which isn't here. installing it from https://bun.sh/install.ps1"
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -Command 'irm https://bun.sh/install.ps1 | iex'
        }
        $env:Path += ";$home_\bin"
        if (-not (Has bun)) { throw 'bun did not install. see https://bun.sh' }
    }
    $bun = (& bun --version) -replace '-.*'
    if ([version]$bun -lt [version]'1.4.0') { throw "osmium needs bun 1.4 or newer, and this is $bun. run this, then try again: bun upgrade" }

    if (Test-Path "$dir\.git") {
        if (-not (Test-Path "$dir\core\cmd\osm.ts")) { throw "$dir is a git repository, but not a whole osmium. move it away, or set `$env:OSM_DIR to another folder." }
        "updating $dir"
        & git -C $dir pull --ff-only
        Check "could not update $dir; git says why above. your changes there are as you left them."
    } else {
        if ((Test-Path $dir) -and (Get-ChildItem -Force $dir | Select-Object -First 1)) { throw "$dir already exists and isn't osmium. move it away, or set `$env:OSM_DIR to another folder." }
        "downloading osmium to $dir"
        & git clone $repo $dir
        Check 'the download failed.'
    }

    'installing dependencies (about 1 gb)'
    Push-Location $dir
    try { & bun install --frozen-lockfile } finally { Pop-Location }
    Check 'the dependencies did not install.'

    $link = "$([Environment]::GetFolderPath('Programs'))\Osmium.lnk"
    if (Test-Path $link) { "replacing osmium in the start menu ($link)" } else { 'building the app and adding it to the start menu' }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$dir\platform\win\build.ps1"
    Check "the app did not build. see $dir\log.txt"

    # osm.cmd is in the folder itself. read PATH unexpanded, so other entries like %USERPROFILE%\bin stay as they are
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    $path = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    if (($path -split ';') -notcontains $dir) {
        $key.SetValue('Path', (@($path.TrimEnd(';'), $dir) | Where-Object { $_ }) -join ';', 'ExpandString')
        [Environment]::SetEnvironmentVariable('OSM_DIR_SET', $null, 'User')   # changes nothing, but tells windows to read PATH again
        "added $dir to your PATH"
    }
    $key.Close()
    if (($env:Path -split ';') -notcontains $dir) { $env:Path += ";$dir" }

    ''
    'done. open osmium from the start menu, or run: osm term'
}

Install-Osmium
