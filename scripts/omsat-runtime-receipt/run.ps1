Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:GITHUB_REPOSITORY -ne 'ZaxbyHub/omsat') {
    throw 'Use the disposable OMSAT hosted runner.'
}
Add-Type -Path (Join-Path $PSScriptRoot 'QualificationProcess.cs')
$stage = Join-Path $env:RUNNER_TEMP "omsat-runtime-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
$install = Join-Path $env:LOCALAPPDATA 'Programs\OMSAT-C'
$profile = Join-Path $env:APPDATA 'omsat-c'
$installer = Join-Path $stage 'OMSAT-C-1.0.25-setup.exe'
$identity = Join-Path $stage 'runtime.json'
$uninstaller = Join-Path $install 'Uninstall OMSAT-C.exe'

function Run-Owned([string]$File, [string]$Arguments, [int]$Seconds) {
    $job = [QualificationProcess]::new($File, $Arguments, [IO.Path]::GetDirectoryName($File))
    try {
        $watch = [Diagnostics.Stopwatch]::StartNew()
        while (-not ($job.Exited -and $job.Active -eq 0)) {
            if ($watch.Elapsed.TotalSeconds -ge $Seconds) { throw "Owned command timed out: $File" }
            Start-Sleep -Milliseconds 400
        }
        if ($job.ExitCode -ne 0) { throw "Owned command exited $($job.ExitCode): $File" }
        Write-Host "Owned command finished with zero active processes: $([IO.Path]::GetFileName($File))"
    } finally {
        $job.Dispose()
    }
}

foreach ($item in @($stage, $install, $profile)) {
    if (Test-Path -LiteralPath $item) { throw "Expected clean runner path: $item" }
}
New-Item -Path $stage -ItemType Directory | Out-Null
try {
    $url = 'https://github.com/ZaxbyHub/omsat/releases/download/v1.0.25/OMSAT-C-1.0.25-setup.exe'
    $curlArgs = @('--fail', '--silent', '--show-error', '--location', '--max-redirs', '5',
        '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '20',
        '--max-time', '120', '--max-filesize', '526596998', '--output', $installer, $url)
    & curl.exe @curlArgs
    if ($LASTEXITCODE -ne 0) { throw "Candidate download exited $LASTEXITCODE." }
    $sha = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
    if ((Get-Item -LiteralPath $installer).Length -ne 526596998 -or
        $sha -cne 'c5aa587343275f421e980d3d6fb105e94a3cb100e983ba96e4ad127ef9d3e7b6') {
        throw 'Candidate installer pin mismatch.'
    }
    Write-Host "Verified candidate installer v1.0.25 SHA-256 $sha."
    Run-Owned $installer '/S' 145
    $exe = Join-Path $install 'OMSAT-C.exe'
    $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe).ProductVersion
    if ($version -notin @('1.0.25', '1.0.25.0')) { throw "Unexpected installed version: $version" }
    $python = (Get-Command python.exe).Source
    $measure = Join-Path $PSScriptRoot 'hash-runtime.py'
    $runtime = Join-Path $install 'resources\python-runtime'
    Run-Owned $python ('"{0}" "{1}" "{2}"' -f $measure, $runtime, $identity) 75
    if ((Get-Item -LiteralPath $identity).Length -gt 1024) { throw 'Runtime receipt is too large.' }
    Write-Host "Installed runtime identity: $(Get-Content -LiteralPath $identity -Raw)"
} finally {
    try {
        if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
            Run-Owned $uninstaller '/S --delete-app-data' 65
        }
        if ((Test-Path -LiteralPath $install) -or (Test-Path -LiteralPath $profile)) {
            throw 'Runtime probe install tree or profile remains.'
        }
    } finally {
        foreach ($file in @($installer, $identity)) {
            if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
        }
        if (Get-ChildItem -LiteralPath $stage -Force | Select-Object -First 1) { throw 'Probe staging is not empty.' }
        Remove-Item -LiteralPath $stage
        if (Test-Path -LiteralPath $stage) { throw 'Probe staging remains.' }
        Write-Host 'Verified probe staging, installation processes and profile cleanup.'
    }
}
