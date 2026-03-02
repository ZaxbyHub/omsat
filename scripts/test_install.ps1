<#
.SYNOPSIS
    Test OMSAT-C silent installation for air-gapped deployment
.DESCRIPTION
    Performs silent install, file verification, and launch testing
.PARAMETER InstallerPath
    Path to the installer executable
.EXAMPLE
    .\test_install.ps1 -InstallerPath "..\OMSAT-C-1.0.15-setup.exe"
#>

param(
    [Parameter(Mandatory=$true)]
    [string]$InstallerPath,

    [string]$InstallDir = "$env:LOCALAPPDATA\Programs\OMSAT-C",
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
    $env:OMSAT_INSTALL_LOG = $logFile

    Write-TestStep "Running silent install..."
    $process = Start-Process `
        -FilePath $InstallerPath `
        -ArgumentList "/S" `
        -Wait `
        -PassThru `
        -NoNewWindow `
        -RedirectStandardOutput $logFile `
        -RedirectStandardError $errorLogFile

    # Wait for installation to complete
    Start-Sleep -Seconds 5

    # Check exit code
    if ($process.ExitCode -eq 0) {
        Write-TestSuccess "Installation completed successfully (Exit Code: $process.ExitCode)"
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
        Write-TestFailure "Installation failed (Exit Code: $process.ExitCode)"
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
    Write-TestHeader "Test 3: Verify Installation Files"

    $requiredFiles = @(
        "OMSAT-C.exe",
        "resources\app\python\inference_worker.py",
        "resources\app\python-runtime\python.exe",
        "resources\app\data\models\medasr-openvino\openvino_model.xml"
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
    Write-TestHeader "Test 4: Air-gapped Network Block (Optional)"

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
    Write-TestHeader "Test 5: Application Launch Test"

    if ($SkipLaunchTest) {
        Write-Host "  (Skipped by parameter)" -ForegroundColor DarkGray
        Write-TestResult "SKIP" "Launch test skipped"
        return $true
    }

    $exePath = Join-Path $InstallDir "OMSAT-C.exe"

    Write-TestStep "Launching application..."

    # Start process with timeout
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $exePath
    $startInfo.Arguments = "--version"
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.CreateNoWindow = $true

    try {
        $process = [System.Diagnostics.Process]::Start($startInfo)
    }
    catch {
        Write-TestFailure "Failed to start process: $_"
        Write-TestResult "FAIL" "Application launch failed"
        return $false
    }

    # Wait for the process to complete (with timeout)
    $completed = $process.WaitForExit($TimeoutSeconds * 1000)

    if (-not $completed) {
        Write-TestFailure "Application launch timed out after $TimeoutSeconds seconds"
        Write-TestResult "FAIL" "Application launch timed out"
        $process.Kill()
        return $false
    }

    # Give it a moment to fully initialize
    Start-Sleep -Seconds 2

    if ($process.ExitCode -eq 0) {
        Write-TestSuccess "Application launched successfully (Exit Code: $process.ExitCode)"
        Write-TestResult "PASS" "Application launch successful"

        # Verify process is still running briefly
        Write-TestStep "Verifying process stability..."
        Start-Sleep -Seconds 1

        $processId = $process.Id
        $stillRunning = Get-Process -Id $processId -ErrorAction SilentlyContinue

        if ($stillRunning) {
            Write-TestSuccess "Process remained stable for 1 second"
            # Clean shutdown
            $process | Stop-Process -Force -ErrorAction SilentlyContinue
            Start-Sleep -Seconds 1
        }
        else {
            Write-TestFailure "Process exited immediately"
            Write-TestResult "FAIL" "Process exited immediately"
        }
        return $true
    }
    else {
        Write-TestFailure "Application failed to launch (Exit Code: $process.ExitCode)"
        Write-TestResult "FAIL" "Application launch failed"

        # Check common reasons
        $missingDeps = Get-ChildItem $InstallDir -Filter "*.dll" -ErrorAction SilentlyContinue
        if ($missingDeps.Count -eq 0) {
            Write-Host "  Note: DLLs appear to be present" -ForegroundColor DarkGray
        }

        return $false
    }
}

function Test-InstallationDirectory {
    Write-TestHeader "Test 6: Verify Installation Directory"

    Write-TestStep "Checking installation directory..."

    if (-not (Test-Path $InstallDir)) {
        Write-TestFailure "Installation directory not found: $InstallDir"
        Write-TestResult "FAIL" "Installation directory missing"
        return $false
    }

    $dirInfo = Get-Item $InstallDir
    Write-TestSuccess "Directory exists: $InstallDir"
    Write-TestSuccess "Size: $([math]::Round($dirInfo.Length / 1MB, 2)) MB"

    # List top-level files
    $files = Get-ChildItem $InstallDir -File
    Write-Host "  Top-level files:" -ForegroundColor DarkGray
    foreach ($file in $files) {
        $fileSizeKB = [math]::Round($file.Length / 1KB, 2)
        Write-Host "    $($file.Name) - Size: $fileSizeKB KB" -ForegroundColor DarkGray
    }

    Write-TestResult "PASS" "Installation directory exists"
    return $true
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

    Write-Host "  Total Tests:  $total" -ForegroundColor White
    Write-Host "  Passed:       $passed" -ForegroundColor Green
    Write-Host "  Failed:       $failed" -ForegroundColor Red
    Write-Host "  Skipped:      $skipped" -ForegroundColor DarkGray

    if ($script:TestPassed) {
        Write-Host "`n  [OK] ALL TESTS PASSED" -ForegroundColor Green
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

    # Run all tests
    Test-InstallerExists
    Test-InstallationDirectory
    Test-SilentInstall
    Test-InstallationFiles
    Test-NetworkBlock
    Test-AppLaunch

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
