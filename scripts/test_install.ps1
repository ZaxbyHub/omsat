<#
.SYNOPSIS
    Test OMSAT-C silent installation for air-gapped deployment
.DESCRIPTION
    Performs silent install, file verification, launch testing (liveness then
    clean stop), and an uninstaller opt-in data-wipe leg. The uninstaller leg
    runs LAST and removes the app and its user data - run this suite on a
    clean test machine.
.PARAMETER InstallerPath
    Path to the installer executable (OMSAT-C-<version>-setup.exe)
.PARAMETER InstallDir
    Installation directory to verify (default: per-user install location)
.PARAMETER TimeoutSeconds
    Upper bound for the silent install, the launch liveness window, and the
    uninstaller completion poll
.EXAMPLE
    .\test_install.ps1 -InstallerPath "..\OMSAT-C-<version>-setup.exe"
#>

param(
    [Parameter(Mandatory=$true)]
    [string]$InstallerPath,

    [string]$InstallDir = "$env:LOCALAPPDATA\Programs\OMSAT-C",
    [ValidateRange(1, [int]::MaxValue)]
    [int]$TimeoutSeconds = 300,
    [switch]$SkipNetworkBlock,
    [switch]$SkipLaunchTest
)

# Colors for output
$script:TestPassed = $true
$script:TestResults = @()

function Write-TestHeader {
    param([string]$Message)
    Write-Host "`n$Message" -ForegroundColor Cyan
}

function Write-TestStep {
    param([string]$Message)
    Write-Host "  $Message" -NoNewline
}

function Write-TestSuccess {
    param([string]$Message)
    Write-Host "  [OK] $Message" -ForegroundColor Green
}

function Write-TestFailure {
    param([string]$Message)
    Write-Host "  [FAIL] $Message" -ForegroundColor Red
    $script:TestPassed = $false
}

function Write-TestResult {
    param([string]$Status, [string]$Message)
    $result = [PSCustomObject]@{
        Test = $Message
        Status = $Status
        Timestamp = Get-Date
    }
    $script:TestResults += $result
}

function Test-InstallerExists {
    Write-TestHeader "Test 1: Verify Installer Exists"

    if (-not (Test-Path $InstallerPath)) {
        Write-TestFailure "Installer not found at: $InstallerPath"
        Write-TestResult "FAIL" "Installer not found"
        return $false
    }

    $installerInfo = Get-Item $InstallerPath
    Write-TestSuccess "Installer found: $($installerInfo.Name)"
    Write-TestSuccess "Size: $([math]::Round($installerInfo.Length / 1MB, 2)) MB"
    Write-TestResult "PASS" "Installer found"
    return $true
}

function Test-SilentInstall {
    Write-TestHeader "Test 2: Silent Installation"

    # Create temp log files
    $logFile = "$env:TEMP\omsat-install-log.txt"
    $errorLogFile = "$env:TEMP\omsat-install-error.txt"

    Write-TestStep "Running silent install..."

    # -Wait is unbounded; start detached and bound the wait with
    # TimeoutSeconds so a hung installer cannot stall the suite forever.
    $process = Start-Process `
        -FilePath $InstallerPath `
        -ArgumentList "/S" `
        -PassThru `
        -NoNewWindow `
        -RedirectStandardOutput $logFile `
        -RedirectStandardError $errorLogFile

    # With -PassThru + output redirection, ExitCode stays $null after
    # WaitForExit unless the handle was read while the process was alive.
    $null = $process.Handle

    $completed = $process.WaitForExit($TimeoutSeconds * 1000)

    if (-not $completed) {
        Write-TestFailure "Silent install timed out after $TimeoutSeconds seconds"
        Write-TestResult "FAIL" "Silent install timed out"
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
        return $false
    }

    # Check exit code
    if ($process.ExitCode -eq 0) {
        Write-TestSuccess "Installation completed successfully (Exit Code: $($process.ExitCode))"
        Write-TestResult "PASS" "Silent install completed with exit code 0"

        # Show log excerpt
        if (Test-Path $logFile) {
            $logContent = Get-Content $logFile -Tail 20
            if ($logContent) {
                Write-Host "  Log excerpt:" -ForegroundColor DarkGray
                foreach ($line in $logContent) {
                    Write-Host "    $line" -ForegroundColor DarkGray
                }
            }
        }
        return $true
    }
    else {
        Write-TestFailure "Installation failed (Exit Code: $($process.ExitCode))"
        Write-TestResult "FAIL" "Silent install failed with exit code $($process.ExitCode)"

        # Show log content on failure
        if (Test-Path $logFile) {
            Write-Host "  Install log:" -ForegroundColor DarkGray
            Get-Content $logFile | ForEach-Object {
                Write-Host "    $_" -ForegroundColor DarkGray
            }
        }
        return $false
    }
}

function Test-InstallationFiles {
    Write-TestHeader "Test 4: Verify Installation Files"

    # Paths must match the real install layout: the app ships in app.asar and
    # electron-builder extraResources land at the resources root; the bundled
    # Python runtime is a venv, so its interpreter lives under Scripts\.
    $requiredFiles = @(
        "OMSAT-C.exe",
        "resources\python\inference_worker.py",
        "resources\python-runtime\Scripts\python.exe",
        "resources\data\models\medasr-openvino\openvino_model.xml"
    )

    $allFilesPresent = $true

    foreach ($file in $requiredFiles) {
        $filePath = Join-Path $InstallDir $file
        Write-TestStep "Checking: $file ..."

        if (-not (Test-Path $filePath)) {
            Write-TestFailure "Missing: $file"
            $allFilesPresent = $false
            continue
        }

        $fileInfo = Get-Item $filePath
        $sizeKB = [math]::Round($fileInfo.Length / 1KB, 2)

        if ($fileInfo.Length -gt 0) {
            Write-TestSuccess "Found (Size: $sizeKB KB)"
        }
        else {
            Write-TestFailure "Empty file"
            $allFilesPresent = $false
        }
    }

    if ($allFilesPresent) {
        Write-TestResult "PASS" "All required files present"
    }
    else {
        Write-TestResult "FAIL" "Some required files missing"
    }

    return $allFilesPresent
}

function Test-NetworkBlock {
    Write-TestHeader "Test 5: Air-gapped Network Block (Optional)"

    if ($SkipNetworkBlock) {
        Write-Host "  (Skipped by parameter)" -ForegroundColor DarkGray
        Write-TestResult "SKIP" "Network block test skipped"
        return $true
    }

    Write-TestStep "Attempting network access (should fail in air-gapped mode)..."
    $result = Test-NetConnection -ComputerName "example.com" -Port 443 -InformationLevel Quiet -ErrorAction SilentlyContinue

    if (-not $result) {
        Write-TestSuccess "Network access blocked (air-gapped: PASS)"
        Write-TestResult "PASS" "Network access blocked as expected"
    }
    else {
        Write-TestFailure "Network access available (air-gapped: FAIL)"
        Write-TestResult "FAIL" "Network access still available"
        return $false
    }

    return $true
}

function Test-AppLaunch {
    Write-TestHeader "Test 6: Application Launch Test"

    if ($SkipLaunchTest) {
        Write-Host "  (Skipped by parameter)" -ForegroundColor DarkGray
        Write-TestResult "SKIP" "Launch test skipped"
        return $true
    }

    $exePath = Join-Path $InstallDir "OMSAT-C.exe"

    Write-TestStep "Launching application..."

    # The app is a GUI application with no version CLI contract: the honest
    # launch signal is liveness for a bounded window, then a clean stop.
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $exePath
    $startInfo.WorkingDirectory = $InstallDir
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true

    try {
        $process = [System.Diagnostics.Process]::Start($startInfo)
    }
    catch {
        Write-TestFailure "Failed to start process: $_"
        Write-TestResult "FAIL" "Application launch failed"
        return $false
    }

    # Liveness window: the process must still be alive after a bounded wait
    # (5 s, capped by TimeoutSeconds). An app that has a single-instance lock
    # (this app does) exits immediately if another instance is running.
    $livenessSeconds = [Math]::Min(5, $TimeoutSeconds)
    $deadline = (Get-Date).AddSeconds($livenessSeconds)
    $exitedEarly = $false

    while ((Get-Date) -lt $deadline) {
        if ($process.HasExited) {
            $exitedEarly = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }

    if ($exitedEarly) {
        Write-TestFailure "Application exited within the ${livenessSeconds}s liveness window (Exit Code: $($process.ExitCode))"
        Write-Host "  Hint: another OMSAT-C instance may already be running (single-instance lock), or the app failed to start." -ForegroundColor DarkGray
        Write-TestResult "FAIL" "Application exited during liveness window"
        return $false
    }

    Write-TestSuccess "Application stayed alive for $livenessSeconds seconds"
    Write-TestResult "PASS" "Application launch successful"

    # Clean stop via the app's quit path (window-close message), with a
    # force tree-kill fallback so the suite can never leave the app (or its
    # python worker) running. The recorded result states which path ran.
    Write-TestStep "Stopping application cleanly..."
    $null = $process.CloseMainWindow()

    $stoppedGracefully = $false
    if ($process.WaitForExit(10000)) {
        $stoppedGracefully = $true
    }
    else {
        Write-Host "  Graceful close timed out; forcing stop (process tree)." -ForegroundColor DarkGray
        taskkill /PID $process.Id /T /F 2>$null | Out-Null
        $process.WaitForExit(5000) | Out-Null
    }

    if ($process.HasExited) {
        if ($stoppedGracefully) {
            Write-TestSuccess "Application stopped cleanly"
            Write-TestResult "PASS" "Application clean stop"
        }
        else {
            Write-TestSuccess "Application stopped (force-killed after the graceful close timed out)"
            Write-TestResult "PASS" "Application stop required force-kill"
        }
    }
    else {
        Write-TestFailure "Application did not stop"
        Write-TestResult "FAIL" "Application clean stop"
        return $false
    }

    return $true
}

function Test-InstallationDirectory {
    Write-TestHeader "Test 3: Verify Installation Directory"

    Write-TestStep "Checking installation directory..."

    # Runs AFTER Test-SilentInstall: on a clean machine the directory exists
    # only once the installer has created it.
    if (-not (Test-Path $InstallDir)) {
        Write-TestFailure "Installation directory not found: $InstallDir"
        Write-TestResult "FAIL" "Installation directory missing"
        return $false
    }

    Write-TestSuccess "Directory exists: $InstallDir"

    # List top-level entries
    $entries = Get-ChildItem $InstallDir
    Write-Host "  Top-level entries ($($entries.Count)):" -ForegroundColor DarkGray
    foreach ($entry in $entries | Select-Object -First 20) {
        Write-Host "    $($entry.Name)" -ForegroundColor DarkGray
    }

    Write-TestResult "PASS" "Installation directory exists"
    return $true
}

function Test-UninstallerDataWipe {
    Write-TestHeader "Test 7: Uninstaller Opt-In Data Wipe"

    # Never run the destructive leg on a suite that has already failed: a
    # broken install must not end with an uninstaller pass against it.
    if (-not $script:TestPassed) {
        Write-Host "  (Skipped: earlier tests failed - the destructive uninstaller leg needs a green suite)" -ForegroundColor DarkGray
        Write-TestResult "SKIP" "Uninstaller data wipe skipped (earlier failures)"
        return $true
    }

    # The electron-builder convention for a silent opt-in uninstall is the
    # --delete-app-data flag; the interactive checkbox page covers the
    # assisted flow (its default-keep leg is proven by the compiled NSIS
    # self-test in the installer trace). This leg must run LAST: it removes
    # the app and, by design, the user data it seeded.
    $uninstallerPath = Join-Path $InstallDir "Uninstall OMSAT-C.exe"

    if (-not (Test-Path $uninstallerPath)) {
        Write-TestFailure "Uninstaller not found at: $uninstallerPath"
        Write-TestResult "FAIL" "Uninstaller not found"
        return $false
    }

    # Destructive-leg guard: the seed below overwrites user_vocab.json, so
    # refuse to run on a machine that carries a real vocabulary file. On a
    # clean machine this directory was created by this suite's own launch
    # test and contains no user_vocab.json.
    $dataDirCanon = Join-Path $env:APPDATA "omsat-c"
    $dataDirAlt = Join-Path $env:APPDATA "OMSAT-C"
    $seedDir = $dataDirCanon
    if (Test-Path (Join-Path $seedDir "user_vocab.json")) {
        Write-Host "  (Skipped: $seedDir\user_vocab.json already exists - not a clean machine; move or remove it to run the wipe leg)" -ForegroundColor DarkGray
        Write-TestResult "SKIP" "Uninstaller data wipe skipped (pre-existing user data)"
        return $true
    }

    # Seed markers in the real user-data directory. Electron's userData is
    # %APPDATA%\<package.json name> (omsat-c); %APPDATA%\<productName>
    # (OMSAT-C) is the same directory on case-insensitive Windows - the
    # uninstaller's wipe targets both electron-builder names, and the
    # assertion below checks both spellings for removal.
    New-Item -ItemType Directory -Path $seedDir -Force | Out-Null
    Set-Content -Path (Join-Path $seedDir "user_vocab.json") -Value '{"version":1,"corrections":[]}'
    New-Item -ItemType Directory -Path (Join-Path $seedDir "logs") -Force | Out-Null
    Set-Content -Path (Join-Path $seedDir "logs\main.log") -Value "seed"
    Write-TestSuccess "Seeded user-data markers in $seedDir"

    Write-TestStep "Running silent uninstall with opt-in data wipe..."

    # NSIS uninstallers self-copy to a temp dir before doing the work, so the
    # launched process can exit before deletion finishes: poll for the
    # install directory to disappear, bounded by TimeoutSeconds. The
    # launcher's exit code is not meaningful (the deletion runs in the
    # self-copied worker), so it is not reported.
    $process = Start-Process -FilePath $uninstallerPath -ArgumentList "/S", "--delete-app-data" -PassThru
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)

    while ((Test-Path $InstallDir) -and ((Get-Date) -lt $deadline)) {
        Start-Sleep -Seconds 2
    }

    $uninstallOk = $true

    if (Test-Path $InstallDir) {
        # Stop the launcher tree (and any mid-delete worker we can reach)
        # before asserting on state, so the suite never reports against a
        # wipe that is still running or leaves processes behind.
        taskkill /PID $process.Id /T /F 2>$null | Out-Null
        Start-Sleep -Seconds 2
        Write-TestFailure "Install directory still present after $TimeoutSeconds seconds"
        Write-TestResult "FAIL" "Uninstaller did not remove the install directory"
        $uninstallOk = $false
    }
    else {
        Write-TestSuccess "Install directory removed"
        Write-TestResult "PASS" "Uninstaller removed the install directory"
    }

    if ((Test-Path $dataDirCanon) -or (Test-Path $dataDirAlt)) {
        Write-TestFailure "Opted-in user data survived the uninstall: $seedDir"
        Write-TestResult "FAIL" "Uninstaller data wipe did not remove user data"
        $uninstallOk = $false
    }
    else {
        Write-TestSuccess "Opted-in user data removed ($seedDir)"
        Write-TestResult "PASS" "Uninstaller opt-in data wipe removed user data"
    }

    return $uninstallOk
}

function Show-TestSummary {
    Write-Host "`n" -NoNewline
    Write-Host "========================================" -ForegroundColor Cyan
    Write-Host "          INSTALLATION TEST SUMMARY       " -ForegroundColor Cyan
    Write-Host "========================================" -ForegroundColor Cyan

    $passed = ($script:TestResults | Where-Object { $_.Status -eq "PASS" }).Count
    $failed = ($script:TestResults | Where-Object { $_.Status -eq "FAIL" }).Count
    $skipped = ($script:TestResults | Where-Object { $_.Status -eq "SKIP" }).Count
    $total = $script:TestResults.Count

    Write-Host "  Result rows:  $total" -ForegroundColor White
    Write-Host "  Passed:       $passed" -ForegroundColor Green
    Write-Host "  Failed:       $failed" -ForegroundColor Red
    Write-Host "  Skipped:      $skipped" -ForegroundColor DarkGray

    if ($script:TestPassed) {
        $skipNote = ""
        if ($skipped -gt 0) { $skipNote = " ($skipped check(s) skipped - read the rows above)" }
        Write-Host "`n  [OK] ALL EXECUTED TESTS PASSED$skipNote" -ForegroundColor Green
        Write-Host "  [OK] Installation is ready for air-gapped deployment" -ForegroundColor Green
    }
    else {
        Write-Host "`n  [FAIL] SOME TESTS FAILED" -ForegroundColor Red
        Write-Host "  [FAIL] Review the failures above and address before deployment" -ForegroundColor Red
    }

    Write-Host "`n  Detailed Results:" -ForegroundColor White
    foreach ($result in $script:TestResults) {
        $color = switch ($result.Status) {
            "PASS" { "Green" }
            "FAIL" { "Red" }
            "SKIP" { "DarkGray" }
            default { "White" }
        }
        $symbol = switch ($result.Status) {
            "PASS" { "[OK]" }
            "FAIL" { "[FAIL]" }
            "SKIP" { "[SKIP]" }
            default { "[?]" }
        }
        Write-Host "    $symbol $($result.Test)" -ForegroundColor $color
    }

    Write-Host "`n" -NoNewline
}

# Main execution
try {
    Write-Host "`n========================================" -ForegroundColor Cyan
    Write-Host "        OMSAT-C AIR-GAPPED INSTALLATION TEST   " -ForegroundColor Cyan
    Write-Host "========================================" -ForegroundColor Cyan
    Write-Host "  Target Installer: $InstallerPath"
    Write-Host "  Install Directory: $InstallDir"
    Write-Host "  Timeout: $TimeoutSeconds seconds"
    Write-Host "  Network Block: $(-not $SkipNetworkBlock)"
    Write-Host "  Launch Test: $(-not $SkipLaunchTest)"
    Write-Host "`n" -NoNewline

    # Install first, then verify against what the installer produced.
    # Test-UninstallerDataWipe runs LAST: it removes the app.
    Test-InstallerExists
    Test-SilentInstall
    Test-InstallationDirectory
    Test-InstallationFiles
    Test-NetworkBlock
    Test-AppLaunch
    Test-UninstallerDataWipe

    # Show summary
    Show-TestSummary

    # Set exit code
    if ($script:TestPassed) {
        exit 0
    }
    else {
        exit 1
    }
}
catch {
    Write-Host "`n  [FAIL] TEST ERROR: $_" -ForegroundColor Red
    Write-Host "  Full error: $($_.Exception.Message)" -ForegroundColor Red
    if ($_.InvocationInfo) {
        Write-Host "  At: $($_.InvocationInfo.PositionMessage)" -ForegroundColor Yellow
    }
    Write-Host "`n  Test interrupted." -ForegroundColor Yellow

    # Show partial results if available
    if ($script:TestResults.Count -gt 0) {
        Write-Host "`n  Partial Results:" -ForegroundColor White
        foreach ($result in $script:TestResults) {
            $color = switch ($result.Status) {
                "PASS" { "Green" }
                "FAIL" { "Red" }
                "SKIP" { "DarkGray" }
                default { "White" }
            }
            Write-Host "    $($result.Status) $($result.Test)" -ForegroundColor $color
        }
    }

    exit 1
}
