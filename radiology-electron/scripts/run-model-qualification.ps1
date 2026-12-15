param([Parameter(Mandatory=$true)][string]$ReferenceAudio)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
function Normalize-DirectoryPath([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) {
        $full = $full.TrimEnd([char[]]@([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar))
    }
    return $full
}
$app = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$reference = (Resolve-Path -LiteralPath $ReferenceAudio).ProviderPath
$pythonCommand = Get-Command python -CommandType Application -TotalCount 1 -ErrorAction Stop
$pythonCandidate = (Resolve-Path -LiteralPath $pythonCommand.Source -ErrorAction Stop).ProviderPath
$pythonOutput = @(& $pythonCandidate -I -c 'import sys; print(sys.executable)')
if ($LASTEXITCODE -ne 0 -or $pythonOutput.Count -ne 1 -or [string]::IsNullOrWhiteSpace([string]$pythonOutput[0])) {
    throw 'Could not resolve one Python interpreter executable'
}
$pythonReported = [string]$pythonOutput[0]
if ([IO.Path]::GetFullPath($pythonReported) -ne $pythonReported -or -not (Test-Path -LiteralPath $pythonReported -PathType Leaf)) {
    throw 'Python reported an invalid interpreter path'
}
$python = (Resolve-Path -LiteralPath $pythonReported -ErrorAction Stop).ProviderPath
$run = [Guid]::NewGuid().ToString('N')
$tempParent = Normalize-DirectoryPath (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
$private = Join-Path $tempParent "omsat-model-qualification-$run"
New-Item -ItemType Directory -Path $private | Out-Null
$private = Normalize-DirectoryPath (Resolve-Path -LiteralPath $private).ProviderPath
$artifacts = Join-Path $private 'artifacts'
New-Item -ItemType Directory -Path $artifacts | Out-Null
$previousLocation = Get-Location
$bindings = @{
    TEMP = $private
    TMP = $private
    OMSAT_TEST_APP_DIR = $app
    OMSAT_TEST_PYTHON = $python
    OMSAT_NUM_THREADS = '2'
    SHERPA_NUM_THREADS = '2'
    OMSAT_REQUIRE_CLOSEOUT_REAL_CAPTURE = '1'
    OMSAT_CLOSEOUT_ARTIFACT_ROOT = $artifacts
    OMSAT_CLOSEOUT_CORPUS = (Join-Path $app 'python/closeout_fixtures/manifest.json')
    OMSAT_CLOSEOUT_RUN_ID = $run
    OMSAT_CLOSEOUT_ELECTRON_RECEIPT = (Join-Path $artifacts 'electron.receipt.json')
    OMSAT_CLOSEOUT_WORKER_RECEIPT = (Join-Path $artifacts 'worker.receipt.json')
    PYTHONDONTWRITEBYTECODE = '1'
    ELECTRON_RUN_AS_NODE = $null
    ELECTRON_RENDERER_URL = $null
    OMSAT_ABBREVIATIONS = $null
    OMSAT_SPELL_CORRECT = $null
    INFERENCE_BACKEND = $null
}
$saved = @{}
function Invoke-Checked([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command exited $LASTEXITCODE" }
}
try {
    Set-Location -LiteralPath $app
    foreach ($key in $bindings.Keys) {
        $present = Test-Path -LiteralPath "Env:$key"
        $saved[$key] = [pscustomobject]@{ Present = $present; Value = [Environment]::GetEnvironmentVariable($key, 'Process') }
        if ($null -eq $bindings[$key]) {
            if ($present) { Remove-Item -LiteralPath "Env:$key" }
        } else {
            [Environment]::SetEnvironmentVariable($key, [string]$bindings[$key], 'Process')
        }
    }
    Invoke-Checked 'npm.cmd' @('run', 'build')
    Invoke-Checked 'node' @('node_modules/vitest/vitest.mjs', 'run', '--maxWorkers', '1', 'src/main/__tests__/closeout-model-capture.test.ts')
    Invoke-Checked $python @('python/closeout_worker_capture.py', '--artifact-root', $artifacts, '--reference', $reference, '--run-id', $run)
    Invoke-Checked $python @('-m', 'pytest', 'python/test_closeout_paired_model_gate.py', '-m', 'closeout_real_model',
        '--basetemp', (Join-Path $private 'pytest'), '-p', 'no:cacheprovider')
    Invoke-Checked $python @('python/closeout_qualification_report.py', '--artifact-root', $artifacts)
} finally {
    Set-Location -LiteralPath $previousLocation
    foreach ($key in $saved.Keys) {
        if ($saved[$key].Present) {
            [Environment]::SetEnvironmentVariable($key, [string]$saved[$key].Value, 'Process')
        } elseif (Test-Path -LiteralPath "Env:$key") {
            Remove-Item -LiteralPath "Env:$key"
        }
    }
    $resolvedPrivate = (Resolve-Path -LiteralPath $private).ProviderPath
    $resolvedPrivate = Normalize-DirectoryPath $resolvedPrivate
    $expectedPrivate = Normalize-DirectoryPath (Join-Path $tempParent "omsat-model-qualification-$run")
    $actualParent = Normalize-DirectoryPath (Split-Path -Parent $resolvedPrivate)
    if ($resolvedPrivate -cne $expectedPrivate -or $actualParent -cne $tempParent -or
        (Split-Path -Leaf $resolvedPrivate) -cne "omsat-model-qualification-$run" -or
        (Get-Item -LiteralPath $resolvedPrivate).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected qualification scratch identity'
    }
    try {
        $result = Join-Path (Join-Path $app 'test-results/model-qualification') $run
        New-Item -ItemType Directory -Path $result -Force | Out-Null
        Write-Output "Qualification results: $result"
        foreach ($name in @('worker.receipt.json','electron.receipt.json','worker.endpoint.json','qualification-summary.json')) {
            $path = Join-Path $artifacts $name
            if (Test-Path -LiteralPath $path -PathType Leaf) {
                if ((Get-Item -LiteralPath $path).Length -gt 524288) { throw 'Oversize qualification evidence' }
                Copy-Item -LiteralPath $path -Destination (Join-Path $result $name)
            }
        }
    } finally {
        Remove-Item -LiteralPath $resolvedPrivate -Recurse -Force
        if (Test-Path -LiteralPath $resolvedPrivate) { throw 'Qualification scratch was not cleaned' }
    }
}
