# PowerShell snippet to verify audio input devices
# -------------------------------------------------

Write-Host "=== RADIOLOGY APP AUDIO DIAGNOSTIC ===" -ForegroundColor Cyan

# 1. List all active capture devices via Win32_SoundDevice
Write-Host "`n=== 1. Win32_SoundDevice (Hardware) ===" -ForegroundColor Yellow
$hwDevices = Get-CimInstance -ClassName Win32_SoundDevice | Where-Object { $_.ProductName -notmatch ' NVIDIA' }
if ($hwDevices) {
    $hwDevices | Select-Object ProductName, Status, Manufacturer | Format-Table -AutoSize
} else {
    Write-Warning "No hardware audio devices found via WMI."
}

# 2. List PnP audio endpoint devices that support capture
Write-Host "`n=== 2. PnP Audio Endpoints (Software/OS) ===" -ForegroundColor Yellow
$pnpDevices = Get-PnpDevice -Class AudioEndpoint | Where-Object { $_.Status -eq 'OK' }
if ($pnpDevices) {
    $pnpDevices | Select-Object FriendlyName, Status, Class | Format-Table -AutoSize
} else {
    Write-Warning "No PnP Audio Endpoints found."
}

# 3. Show the privacy consent value for the global microphone setting
Write-Host "`n=== 3. Global Microphone Privacy Setting ===" -ForegroundColor Yellow
$globalKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone'
if (Test-Path $globalKey) {
    $val = Get-ItemProperty -Path $globalKey -Name Value -ErrorAction SilentlyContinue
    Write-Host "Global Consent Value: $($val.Value)" -ForegroundColor Green
    if ($val.Value -ne 'Allow') {
        Write-Warning "Global Microphone Access is NOT set to 'Allow'. This is likely the cause."
    }
} else {
    Write-Warning "Privacy key not found – OS may be pre-Windows 10 or policy-restricted."
}

# 4. Check "Allow desktop apps" setting (NonPackaged)
Write-Host "`n=== 4. Desktop App Permission (NonPackaged) ===" -ForegroundColor Yellow
$nonPackagedKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone\NonPackaged'
if (Test-Path $nonPackagedKey) {
    $val = Get-ItemProperty -Path $nonPackagedKey -Name Value -ErrorAction SilentlyContinue
    Write-Host "Desktop Apps Access: $($val.Value)" -ForegroundColor Green
    if ($val.Value -ne 'Allow') {
         Write-Warning "Desktop Apps Access is DENIED. Electron cannot see the mic."
    }
} else {
    Write-Warning "NonPackaged consent key not found."
}

Write-Host "`n=== DIAGNOSTIC COMPLETE ===" -ForegroundColor Cyan
Write-Host "If 'Desktop Apps Access' is Deny, go to Windows Settings > Privacy & security > Microphone and turn ON 'Let desktop apps access your microphone'."
