Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$realPython = (Microsoft.PowerShell.Core\Get-Command python -CommandType Application -TotalCount 1).Source
$alternate = (Get-Process -Id $PID).Path
$pythonPaths = @($realPython, $alternate)
function Get-Command {
    param([string]$Name, [string]$CommandType, [int]$TotalCount, [string]$ErrorAction)
    if ($Name -ne 'python' -or $CommandType -ne 'Application') { throw 'Unexpected command lookup' }
    foreach ($path in ($pythonPaths | Select-Object -First $(if ($TotalCount) { $TotalCount } else { 2 }))) {
        [pscustomobject]@{ Source = $path }
    }
}

function npm.cmd {
    $global:LASTEXITCODE = if ($abortBuild) { 23 } else { 0 }
}

function node {
    $bound = $env:OMSAT_TEST_PYTHON
    if ($bound -ne $resolvedInterpreter -or -not (Test-Path -LiteralPath $bound -PathType Leaf)) {
        throw 'Node did not receive exactly the executing Python interpreter'
    }
    foreach ($name in @('ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','OMSAT_ABBREVIATIONS','OMSAT_SPELL_CORRECT','INFERENCE_BACKEND')) {
        if ([Environment]::GetEnvironmentVariables('Process').Contains($name)) {
            throw "Node received optional variable $name"
        }
    }
    if ($env:OMSAT_TEST_UNBOUND_SENTINEL -cne 'preserve-me') { throw 'Node did not preserve an unbound process variable' }
    $global:LASTEXITCODE = 0
}

$tempBase = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd([char[]]@([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar))
$leaf = 'omsat-model-qualification-test-' + [Guid]::NewGuid().ToString('N')
$fixture = Join-Path $tempBase $leaf
$oldTmp = $env:TMP
$oldTemp = $env:TEMP
$environmentNames = @('ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','OMSAT_ABBREVIATIONS','OMSAT_SPELL_CORRECT','INFERENCE_BACKEND','OMSAT_TEST_UNBOUND_SENTINEL','OMSAT_CLOSEOUT_RUN_ID')
$environmentBefore = @{}
foreach ($name in $environmentNames) { $environmentBefore[$name] = [pscustomobject]@{ Present = Test-Path -LiteralPath "Env:$name"; Value = [Environment]::GetEnvironmentVariable($name, 'Process') } }
try {
    New-Item -ItemType Directory -Path $fixture | Out-Null
    $app = Join-Path $fixture 'app'
    $scripts = Join-Path $app 'scripts'
    $python = Join-Path $app 'python'
    $scratch = Join-Path $fixture 'scratch'
    New-Item -ItemType Directory -Path $scripts, $python, $scratch | Out-Null
    $harness = Join-Path $scripts 'run-model-qualification.ps1'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'run-model-qualification.ps1') -Destination $harness
    $reference = Join-Path $fixture 'reference.wav'
    [IO.File]::WriteAllText($reference, 'stub reference consumed only by fake capture')
    [IO.File]::WriteAllText((Join-Path $python 'closeout_worker_capture.py'), 'pass')
    [IO.File]::WriteAllText((Join-Path $app 'pytest.py'), 'pass')
    [IO.File]::WriteAllText((Join-Path $python 'closeout_qualification_report.py'), @'
import os
from pathlib import Path
Path(os.environ["OMSAT_CLOSEOUT_ARTIFACT_ROOT"], "qualification-summary.json").write_text(
    os.environ["OMSAT_CLOSEOUT_RUN_ID"], encoding="ascii"
)
'@)
    $resolvedInterpreter = & $realPython -I -c 'import sys; print(sys.executable)'
    if ($LASTEXITCODE -ne 0) { throw 'Fixture could not resolve Python' }
    $env:TEMP = $scratch + [IO.Path]::DirectorySeparatorChar
    $env:TMP = $env:TEMP
    foreach ($name in @('ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','OMSAT_ABBREVIATIONS','OMSAT_SPELL_CORRECT','INFERENCE_BACKEND')) { [Environment]::SetEnvironmentVariable($name, 'fixture-value', 'Process') }
    [Environment]::SetEnvironmentVariable('OMSAT_TEST_UNBOUND_SENTINEL', 'preserve-me', 'Process')
    if (Test-Path -LiteralPath Env:OMSAT_CLOSEOUT_RUN_ID) { Remove-Item -LiteralPath Env:OMSAT_CLOSEOUT_RUN_ID }
    $expectedEnvironment = @{}
    foreach ($name in $environmentNames) {
        $expectedEnvironment[$name] = [pscustomobject]@{
            Present = Test-Path -LiteralPath "Env:$name"
            Value = [Environment]::GetEnvironmentVariable($name, 'Process')
        }
    }

    $abortBuild = $false
    & $harness -ReferenceAudio $reference
    foreach ($name in $environmentNames) {
        if ([Environment]::GetEnvironmentVariables('Process').Contains($name) -ne $expectedEnvironment[$name].Present -or
            [Environment]::GetEnvironmentVariable($name, 'Process') -cne $expectedEnvironment[$name].Value) { throw "Process environment was not restored for $name after success" }
    }
    $results = Join-Path $app 'test-results/model-qualification'
    $before = @(Get-ChildItem -LiteralPath $results -Directory)
    if ($before.Count -ne 1) { throw 'Expected one completed result directory' }
    $summary = Join-Path $before[0].FullName 'qualification-summary.json'
    if ([IO.File]::ReadAllText($summary) -cne $before[0].Name) { throw 'Summary is not bound to its run' }

    $abortBuild = $true
    try {
        & $harness -ReferenceAudio $reference
        throw 'Early build failure was not propagated'
    } catch {
        if ($_.Exception.Message -cne 'npm.cmd exited 23') { throw }
        # The injected failure has been asserted and must not escape the test wrapper.
        $global:LASTEXITCODE = 0
    }
    foreach ($name in $environmentNames) {
        if ([Environment]::GetEnvironmentVariables('Process').Contains($name) -ne $expectedEnvironment[$name].Present -or
            [Environment]::GetEnvironmentVariable($name, 'Process') -cne $expectedEnvironment[$name].Value) { throw "Process environment was not restored for $name after failure" }
    }
    $after = @(Get-ChildItem -LiteralPath $results -Directory)
    $failed = @($after | Where-Object Name -CNE $before[0].Name)
    if ($after.Count -ne 2 -or $failed.Count -ne 1 -or
        (Test-Path -LiteralPath (Join-Path $failed[0].FullName 'qualification-summary.json')) -or
        [IO.File]::ReadAllText($summary) -cne $before[0].Name) {
        throw 'Failed attempt mixed its output with a previous passing result'
    }
    if (@(Get-ChildItem -LiteralPath $scratch -Force).Count -ne 0) {
        throw 'Qualification left test-owned scratch directories'
    }
} finally {
    foreach ($name in $environmentNames) {
        if ($environmentBefore[$name].Present) { [Environment]::SetEnvironmentVariable($name, [string]$environmentBefore[$name].Value, 'Process') }
        elseif (Test-Path -LiteralPath "Env:$name") { Remove-Item -LiteralPath "Env:$name" }
    }
    $env:TMP = $oldTmp
    $env:TEMP = $oldTemp
    if (Test-Path -LiteralPath $fixture) {
        $item = Get-Item -LiteralPath $fixture
        if ($item.Parent.FullName -cne $tempBase -or $item.Name -cne $leaf -or
            $item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw 'Refusing to remove unexpected qualification test fixture'
        }
        Remove-Item -LiteralPath $item.FullName -Recurse -Force
        if (Test-Path -LiteralPath $fixture) { throw 'Qualification test fixture was not removed' }
    }
}
Write-Output 'Qualification runner regression passed'
