param([switch]$CleanupOnly)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:GITHUB_REPOSITORY -ne 'ZaxbyHub/omsat') {
    throw 'Use only the disposable GitHub-hosted Windows runner for OMSAT.'
}
Add-Type -Path (Join-Path $PSScriptRoot 'QualificationProcess.cs')
$stage = Join-Path $env:RUNNER_TEMP "omsat-journey-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
$ownerMarker = Join-Path $stage 'owner.txt'
$portMarker = Join-Path $stage 'renderer-port.txt'
$owner = "$env:GITHUB_RUN_ID/$env:GITHUB_RUN_ATTEMPT"
$profile = Join-Path $stage 'profile'
$fixture = Join-Path $stage 'synthetic.wav'
$receipt = Join-Path $stage 'journey.txt'
$installer = Join-Path $stage 'OMSAT-C-1.0.25-setup.exe'
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\OMSAT-C'
$defaultProfile = Join-Path $env:APPDATA 'omsat-c'
$appPath = Join-Path $installDir 'OMSAT-C.exe'
$uninstaller = Join-Path $installDir 'Uninstall OMSAT-C.exe'
$node = (Get-Command node.exe).Source
$winPs = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Wait-Condition([scriptblock]$Condition, [int]$Seconds, [string]$Phase) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (& $Condition) { return }
        Start-Sleep -Milliseconds 400
    } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
    throw "Timeout during $Phase"
}

function Run-Owned([string]$File, [string]$Arguments, [int]$Seconds, [string]$Phase) {
    $job = [QualificationProcess]::new($File, $Arguments, [IO.Path]::GetDirectoryName($File))
    try {
        Write-Host "Started $Phase in owned job (PID $($job.Id))."
        Wait-Condition { $job.Exited -and $job.Active -eq 0 } $Seconds $Phase
        if ($job.ExitCode -ne 0) { throw "$Phase exited $($job.ExitCode)." }
        Write-Host "$Phase exited 0 with zero active job processes."
    } finally {
        $job.Dispose()
    }
}

function Clear-OwnedJourney {
    if (-not (Test-Path -LiteralPath $stage)) {
        if ((Test-Path -LiteralPath $installDir) -or (Test-Path -LiteralPath $defaultProfile)) {
            throw 'Installation or profile remains without a journey ownership marker.'
        }
        Write-Host 'Verified no remaining journey installation, profile or staging directory.'
        return
    }
    $root = [IO.Path]::GetFullPath($env:RUNNER_TEMP)
    $resolved = (Resolve-Path -LiteralPath $stage).ProviderPath
    if ($resolved -ine [IO.Path]::GetFullPath($stage) -or
        -not $resolved.StartsWith($root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -or
        (Get-Item -LiteralPath $stage).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -or
        -not (Test-Path -LiteralPath $ownerMarker -PathType Leaf)) {
        throw 'Unexpected or unowned staging directory path.'
    }
    $marker = Get-Item -LiteralPath $ownerMarker
    if ($marker.Length -gt 80 -or $marker.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -or
        (Get-Content -LiteralPath $ownerMarker -Raw) -cne $owner) {
        throw 'Invalid journey ownership marker.'
    }

    $cleanupErrors = [Collections.Generic.List[string]]::new()
    try {
        Set-Clipboard -Value ''
    } catch {
        $cleanupErrors.Add("Clipboard: $_")
    }
    try {
        if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
            Run-Owned $uninstaller '/S --delete-app-data' 65 'silent uninstaller'
        }
        Wait-Condition { -not (Test-Path -LiteralPath $installDir) } 15 'installed tree removal'
        if (Test-Path -LiteralPath $defaultProfile) { throw 'Default profile remains after uninstall.' }
    } catch {
        $cleanupErrors.Add("Uninstall: $_")
    }
    try {
        if (Test-Path -LiteralPath $portMarker -PathType Leaf) {
            $recordedPort = Get-Content -LiteralPath $portMarker -TotalCount 1
            if ($recordedPort -notmatch '^\d{1,5}$' -or [int]$recordedPort -lt 1 -or [int]$recordedPort -gt 65535) {
                throw 'Invalid renderer listener marker.'
            }
            if (Get-NetTCPConnection -LocalPort ([int]$recordedPort) -State Listen -ErrorAction SilentlyContinue) {
                throw 'The temporary renderer listener remains.'
            }
        }
    } catch {
        $cleanupErrors.Add("Listener: $_")
    }
    # Preserve the owner marker for the independent workflow cleanup if this attempt fails.
    if ($cleanupErrors.Count -ne 0) {
        throw ('Cleanup failed: ' + ($cleanupErrors -join ' | '))
    }
    Remove-Item -LiteralPath $stage -Recurse -Force
    if (Test-Path -LiteralPath $stage) { throw 'Synthetic staging directory remains.' }
    Write-Host 'Verified synthetic fixture, profile and staging cleanup.'
}

if ($CleanupOnly) {
    Clear-OwnedJourney
    exit 0
}

foreach ($path in @($stage, $installDir, $defaultProfile, (Join-Path $env:ProgramFiles 'OMSAT-C'))) {
    if (Test-Path -LiteralPath $path) { throw "Runner is not clean: $path" }
}
New-Item -ItemType Directory -Path $stage, $profile | Out-Null
Set-Content -LiteralPath $ownerMarker -Value $owner -NoNewline
try {
    $url = 'https://github.com/ZaxbyHub/omsat/releases/download/v1.0.25/OMSAT-C-1.0.25-setup.exe'
    $curlArgs = @('--fail', '--silent', '--show-error', '--location', '--max-redirs', '5',
        '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '20',
        '--max-time', '120', '--max-filesize', '526596998', '--output', $installer, $url)
    & curl.exe @curlArgs
    if ($LASTEXITCODE -ne 0) { throw "Candidate download exited $LASTEXITCODE." }
    $hash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
    if ((Get-Item -LiteralPath $installer).Length -ne 526596998 -or
        $hash -cne 'c5aa587343275f421e980d3d6fb105e94a3cb100e983ba96e4ad127ef9d3e7b6') {
        throw 'Candidate installer pin mismatch.'
    }
    Write-Host "Verified candidate v1.0.25 SHA-256 $hash, release source aaec17b58f8c030f4cfbe5ef8fcdf24f8102e880."
    Run-Owned $installer '/S' 145 'silent installer'
    $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($appPath).ProductVersion
    if ($version -notin @('1.0.25', '1.0.25.0')) { throw "Unexpected installed app version: $version" }
    $bundledModel = @(Get-ChildItem -LiteralPath (Join-Path $installDir 'resources') -Recurse -File -Filter 'model.int8.onnx' |
        Select-Object -First 2)
    if ($bundledModel.Count -ne 1) { throw 'Expected one bundled model.int8.onnx' }
    $modelHash = (Get-FileHash -LiteralPath $bundledModel[0].FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($modelHash -cne '2c20f03265ee6144c566fd18b0f7bbb4f0d005d11ce9440dd641920210f4c33a') {
        throw "Bundled model SHA-256 mismatch ($modelHash)."
    }
    Write-Host "Verified bundled MedASR model SHA-256 $modelHash."

    $speech = Join-Path $PSScriptRoot 'speech.ps1'
    $speechArgs = '-NoProfile -NonInteractive -File "{0}" -Path "{1}"' -f $speech, $fixture
    Run-Owned $winPs $speechArgs 25 'local synthetic speech'
    $size = (Get-Item -LiteralPath $fixture).Length
    if ($size -lt 192044 -or $size -gt 1200044) { throw "Invalid synthetic WAV size: $size" }
    Write-Host "Generated synthetic WAV ($size bytes)."

    $socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    try {
        $socket.Start()
        $debugPort = $socket.LocalEndpoint.Port
    } finally {
        $socket.Stop()
    }
    Set-Content -LiteralPath $portMarker -Value $debugPort -NoNewline
    $options = '--user-data-dir="{0}" --remote-debugging-address=127.0.0.1 --remote-debugging-port={1} --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --use-file-for-fake-audio-capture="{2}"' -f $profile, $debugPort, $fixture
    $app = [QualificationProcess]::new($appPath, $options, $installDir)
    try {
        Wait-Condition {
            if ($app.Exited) { throw "Installed app exited $($app.ExitCode) before its renderer could be tested." }
            $listeners = @(Get-NetTCPConnection -LocalPort $debugPort -State Listen -ErrorAction SilentlyContinue)
            if ($listeners.Count -eq 0) { return $false }
            if (@($listeners | Where-Object {
                $_.OwningProcess -ne $app.Id -or $_.LocalAddress -notin @('127.0.0.1', '::1')
            }).Count) { throw 'Renderer automation listener is not owned by OMSAT and loopback-only.' }
            return $true
        } 30 'opening the renderer automation listener'
        Write-Host 'Verified the installed app owns the loopback-only renderer automation listener.'
        $test = Join-Path $env:GITHUB_WORKSPACE 'radiology-electron\e2e\packaged-journey.cjs'
        try {
            Run-Owned $node ('"{0}" {1} "{2}"' -f $test, $debugPort, $receipt) 245 'packaged renderer journey'
        } finally {
            if (Test-Path -LiteralPath $receipt) {
                if ((Get-Item -LiteralPath $receipt).Length -gt 16384) {
                    throw 'Journey receipt exceeded 16 KiB.'
                }
                Get-Content -LiteralPath $receipt
            }
        }
        if (-not $app.Exited -and -not (Get-Process -Id $app.Id).CloseMainWindow()) {
            throw 'Could not close OMSAT normally.'
        }
        Wait-Condition { $app.Exited -and $app.Active -eq 0 } 30 'graceful packaged app shutdown'
        if ($app.ExitCode -ne 0) { throw "OMSAT shutdown exited $($app.ExitCode)." }
        Write-Host 'Packaged app closed with zero active job processes.'
    } finally {
        $app.Dispose()
        if (Get-NetTCPConnection -LocalPort $debugPort -State Listen -ErrorAction SilentlyContinue) {
            throw 'The temporary renderer listener remains.'
        }
        Write-Host 'Temporary renderer listener removed.'
    }
} catch {
    Write-Host "Journey failed: $_"
    throw
} finally {
    Clear-OwnedJourney
}
Write-Host 'PACKAGED JOURNEY PASS.'
