Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:GITHUB_REPOSITORY -ne 'ZaxbyHub/omsat') {
    throw 'Qualification requires the disposable GitHub-hosted Windows runner for OMSAT.'
}

Add-Type -Path (Join-Path $PSScriptRoot 'QualificationProcess.cs')
$stage = Join-Path $env:RUNNER_TEMP "omsat-100-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\OMSAT-C'
$allUsersDir = Join-Path $env:ProgramFiles 'OMSAT-C'
$profileDir = Join-Path $env:APPDATA 'omsat-c'
$legacyDir = Join-Path $env:APPDATA 'radiology-electron'
$exe = Join-Path $installDir 'OMSAT-C.exe'
$uninstaller = Join-Path $installDir 'Uninstall OMSAT-C.exe'
$python = Join-Path $installDir 'resources\python-runtime\Scripts\python.exe'
$vocab = Join-Path $profileDir 'user_vocab.json'
$rulePrefix = "OMSAT-qualification-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
$ruleNames = [System.Collections.Generic.List[string]]::new()
$stopwatch = [System.Diagnostics.Stopwatch]::StartNew()

function Confirm-Eventually([scriptblock]$Condition, [int]$Seconds, [string]$Label) {
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    do {
        if (& $Condition) { return }
        Start-Sleep -Milliseconds 500
    } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
    throw "Timed out after $Seconds seconds: $Label"
}

function Get-OmsatRegistration {
    foreach ($key in @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
    )) {
        if (-not (Test-Path -LiteralPath $key)) { continue }
        foreach ($entry in Get-ChildItem -LiteralPath $key) {
            $name = $entry.GetValue('DisplayName')
            if ($name -match '^OMSAT-C(?:\s|$)') { $entry }
        }
    }
}

function Assert-InstallAbsent {
    if ((Test-Path -LiteralPath $installDir) -or (Test-Path -LiteralPath $allUsersDir) -or
        @(Get-OmsatRegistration).Count -ne 0) {
        throw 'OMSAT installation directory or uninstall registration is present.'
    }
}

function Assert-Installed([string]$Version) {
    foreach ($file in @($exe, $uninstaller, $python,
        (Join-Path $installDir 'resources\app.asar'),
        (Join-Path $installDir 'resources\python\inference_worker.py'))) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing installed file: $file" }
    }
    $actual = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exe).ProductVersion
    if ($actual -notin @($Version, "$Version.0")) {
        throw "Expected installed version $Version, found $actual."
    }
    $entries = @(Get-OmsatRegistration)
    if ($entries.Count -ne 1 -or $entries[0].GetValue('DisplayVersion') -ne $Version -or
        (Test-Path -LiteralPath $allUsersDir)) {
        throw "Expected exactly one per-user registration for $Version."
    }
    Write-Host "Installed version and per-user registration verified: $Version"
}

function Invoke-Owned([string]$File, [string]$Arguments, [int]$Seconds, [string]$Label) {
    $run = [QualificationProcess]::new($File, $Arguments, [IO.Path]::GetDirectoryName($File))
    try {
        Write-Host "Started $Label in owned job (PID $($run.Id))."
        Confirm-Eventually { $run.Exited -and $run.Active -eq 0 } $Seconds $Label
        if ($run.ExitCode -ne 0) { throw "$Label exited $($run.ExitCode)." }
        Write-Host "$Label exited 0 and its job has zero active processes."
    } finally {
        $run.Dispose()
    }
}

function Install-Omsat([string]$Path, [string]$Version, [string]$Phase) {
    Invoke-Owned $Path '/S' 145 $Phase
    Assert-Installed $Version
    Write-Host "PASS $Phase"
}

function Uninstall-Omsat([bool]$RemoveData) {
    $flags = '/S'
    if ($RemoveData) { $flags += ' --delete-app-data' }
    Invoke-Owned $uninstaller $flags 65 "uninstall (remove data: $RemoveData)"
    Confirm-Eventually {
        -not (Test-Path -LiteralPath $installDir) -and @(Get-OmsatRegistration).Count -eq 0
    } 15 'installation and registration removal'
    Assert-InstallAbsent
}

function Save-Vocabulary([string]$Correction) {
    if (-not (Test-Path -LiteralPath $profileDir)) {
        New-Item -Path $profileDir -ItemType Directory | Out-Null
    }
    $data = @{version = '1.0'; corrections = @{qualificaton = $Correction}}
    $data | ConvertTo-Json -Depth 3 -Compress -WarningAction Stop |
        Set-Content -LiteralPath $vocab -Encoding utf8NoBOM
    (Get-FileHash -LiteralPath $vocab -Algorithm SHA256).Hash
}

function Assert-Vocabulary([string]$Hash) {
    if (-not (Test-Path -LiteralPath $vocab -PathType Leaf) -or
        (Get-FileHash -LiteralPath $vocab -Algorithm SHA256).Hash -cne $Hash) {
        throw 'The synthetic user vocabulary setting was not retained byte for byte.'
    }
}

function Remove-OfflineRules {
    foreach ($name in $ruleNames) {
        Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
        if (Get-NetFirewallRule -PolicyStore ActiveStore -Name $name -ErrorAction SilentlyContinue) {
            throw "Offline rule still active: $name"
        }
    }
    $ruleNames.Clear()
}

function Remove-OwnedProfile {
    if (-not (Test-Path -LiteralPath $profileDir)) { return }
    $resolved = (Resolve-Path -LiteralPath $profileDir).ProviderPath
    $expected = [IO.Path]::GetFullPath((Join-Path $env:APPDATA 'omsat-c'))
    if ($resolved -ine $expected -or
        (Get-Item -LiteralPath $profileDir).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected synthetic profile path.'
    }
    Remove-Item -LiteralPath $profileDir -Recurse -Force
    if (Test-Path -LiteralPath $profileDir) { throw 'Synthetic profile cleanup failed.' }
}

function Assert-OfflineLaunch {
    if (@(Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { $_.Enabled -ne 'True' }).Count) {
        throw 'Every Windows Firewall profile must be enabled to prove the app is offline.'
    }
    $addresses = [System.Net.Dns]::GetHostAddressesAsync('github.com').WaitAsync([TimeSpan]::FromSeconds(8)).GetAwaiter().GetResult()
    $address = $addresses |
        Where-Object AddressFamily -EQ InterNetwork | Select-Object -First 1
    if ($null -eq $address) { throw 'Could not resolve the HTTPS egress control.' }
    $control = Join-Path $stage 'connection-control.py'
    @'
import socket
import sys

try:
    with socket.create_connection((sys.argv[1], 443), timeout=4):
        connected = True
except OSError as error:
    if sys.argv[2] == "denied" and getattr(error, "winerror", None) == 10013:
        sys.exit(0)
    sys.exit(31)
if connected and sys.argv[2] != "allowed":
    sys.exit(32)
'@ | Set-Content -LiteralPath $control -Encoding utf8NoBOM
    Invoke-Owned $python ('"{0}" {1} allowed' -f $control, $address.IPAddressToString) 12 'outbound positive control'

    $programs = @(Get-ChildItem -LiteralPath $installDir -Recurse -File -Filter '*.exe' |
        Select-Object -First 81)
    if ($programs.Count -eq 0 -or $programs.Count -gt 80 -or
        $python -notin $programs.FullName -or $exe -notin $programs.FullName) {
        throw 'Could not bound and enumerate all installed executables for the offline rules.'
    }
    try {
        foreach ($program in $programs) {
            $name = "$rulePrefix-$($ruleNames.Count)"
            $ruleNames.Add($name)
            $rule = @{
                Name=$name; DisplayName=$name; Direction='Outbound'; Action='Block'
                Enabled='True'; Profile='Any'; Program=$program.FullName
            }
            New-NetFirewallRule @rule | Out-Null
            $activeRule = Get-NetFirewallRule -PolicyStore ActiveStore -Name $name
            $activeProgram = ($activeRule | Get-NetFirewallApplicationFilter).Program
            if ($activeRule.Enabled -ne 'True' -or $activeRule.Action -ne 'Block' -or
                $activeRule.Direction -ne 'Outbound' -or $activeProgram -ne $program.FullName) {
                throw "Offline rule is not effective for $($program.FullName)."
            }
        }
        Invoke-Owned $python ('"{0}" {1} denied' -f $control, $address.IPAddressToString) 12 'outbound denied control (WSAEACCES)'
        Write-Host "Outbound egress blocked for $($programs.Count) installed executables."
        $app = [QualificationProcess]::new($exe, '', $installDir)
        try {
            Confirm-Eventually {
                if ($app.Exited) { throw "OMSAT exited before opening a window ($($app.ExitCode))." }
                $window = Get-Process -Id $app.Id
                $window.MainWindowHandle -ne [IntPtr]::Zero -and $window.MainWindowTitle -match 'OMSAT'
            } 55 'visible OMSAT window with outbound egress blocked'
            Write-Host "OMSAT opened its main window with outbound egress blocked: $((Get-Process -Id $app.Id).MainWindowTitle)"
            Start-Sleep -Seconds 4
            if ($app.Exited) { throw 'OMSAT exited during the offline observation period.' }
            if (-not (Get-Process -Id $app.Id).CloseMainWindow()) {
                throw 'Could not request a graceful close of the offline OMSAT window.'
            }
            Confirm-Eventually { $app.Exited -and $app.Active -eq 0 } 20 'offline application and descendant exit'
            if ($app.ExitCode -ne 0) { throw "Offline application exited $($app.ExitCode)." }
            Write-Host 'PASS offline launch and graceful close, zero active job processes'
        } finally {
            $app.Dispose()
        }
    } finally {
        Remove-OfflineRules
    }
    Invoke-Owned $python ('"{0}" {1} allowed' -f $control, $address.IPAddressToString) 12 'outbound restoration control'
}

$releases = @(
    @{Version='1.0.23'; Size=526531927; Hash='761eaf6808fcee9052990a00af41e92a3e3e2dfe3efbdfebf2ec307cf296a9d3'}
    @{Version='1.0.25'; Size=526596998; Hash='c5aa587343275f421e980d3d6fb105e94a3cb100e983ba96e4ad127ef9d3e7b6'}
)
$predecessor = Join-Path $stage 'OMSAT-C-1.0.23-setup.exe'
$candidate = Join-Path $stage 'OMSAT-C-1.0.25-setup.exe'
Assert-InstallAbsent
foreach ($path in @($stage, $profileDir, $legacyDir)) {
    if (Test-Path -LiteralPath $path) { throw "Runner is not clean: $path" }
}
Write-Host "Fresh hosted image: $env:ImageOS $env:ImageVersion"
Write-Host 'Candidate release source: aaec17b58f8c030f4cfbe5ef8fcdf24f8102e880'
New-Item -Path $stage -ItemType Directory | Out-Null
$completed = $false

try {
    foreach ($release in $releases) {
        $name = "OMSAT-C-$($release.Version)-setup.exe"
        $path = Join-Path $stage $name
        $url = "https://github.com/ZaxbyHub/omsat/releases/download/v$($release.Version)/$name"
        $curlArgs = @('--fail', '--silent', '--show-error', '--location', '--max-redirs', '5',
            '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '20',
            '--max-time', '145', '--max-filesize', $release.Size, '--output', $path, $url)
        & curl.exe @curlArgs
        if ($LASTEXITCODE -ne 0) { throw "Download of $name exited $LASTEXITCODE." }
        if ((Get-Item -LiteralPath $path).Length -ne $release.Size -or
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $release.Hash) {
            throw "Release byte count or SHA-256 mismatch: $name"
        }
        Write-Host "Verified $name ($($release.Size) bytes, SHA-256 $($release.Hash))."
    }
    Write-Host 'PASS both installers staged and verified in the same job'

    Install-Omsat $candidate '1.0.25' 'clean candidate install'
    Assert-OfflineLaunch
    $retainHash = Save-Vocabulary 'qualification-retain'
    Uninstall-Omsat $false
    Assert-Vocabulary $retainHash
    Write-Host 'PASS default uninstall removes the application and retains the synthetic vocabulary setting'

    # The next leg starts with a clean application profile and no installation.
    Remove-OwnedProfile

    Install-Omsat $predecessor '1.0.23' 'pinned predecessor install'
    $upgradeHash = Save-Vocabulary 'qualification-upgrade'
    Install-Omsat $candidate '1.0.25' 'in-place upgrade'
    Assert-Vocabulary $upgradeHash
    Assert-OfflineLaunch
    Assert-Vocabulary $upgradeHash
    Write-Host 'PASS synthetic vocabulary setting survives upgrade and offline launch'

    Uninstall-Omsat $true
    if (Test-Path -LiteralPath $profileDir) { throw 'Opt-in uninstall left the synthetic profile.' }
    Write-Host 'PASS opted-in uninstall removes the application and synthetic profile'
    $completed = $true
} finally {
    try {
        Remove-OfflineRules
        if (-not $completed) {
            if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
                Uninstall-Omsat $true
            }
            Remove-OwnedProfile
            Assert-InstallAbsent
        }
    } finally {
        foreach ($file in @($predecessor, $candidate, (Join-Path $stage 'connection-control.py'))) {
            if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
        }
        if (Get-ChildItem -LiteralPath $stage -Force | Select-Object -First 1) {
            throw 'Unexpected staging contents remain.'
        }
        Remove-Item -LiteralPath $stage
        if (Test-Path -LiteralPath $stage) { throw 'Staging directory cleanup failed.' }
        Write-Host 'Staging directory removed and absence verified.'
    }
}
Assert-InstallAbsent
if ((Test-Path -LiteralPath $profileDir) -or (Test-Path -LiteralPath $legacyDir)) {
    throw 'Unexpected profile remains.'
}
Write-Host "QUALIFICATION PASS, install trees, registration, profile, process jobs and staging cleaned in $([int]$stopwatch.Elapsed.TotalSeconds)s."
