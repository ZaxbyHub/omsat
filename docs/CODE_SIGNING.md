# Code Signing & Security Plan

## Current Status (v1.0.15)

**Code signing is NOT implemented** in the current release. This document outlines:
- Why signing was deferred
- Security implications
- Future implementation plan
- Certificate requirements

## Why Signing Was Deferred

### Reasoning

1. **Development Timeline:** Code signing requires:
   - Purchasing an EV (Extended Validation) code signing certificate
   - Identity verification process (3-10 business days)
   - Hardware token or HSM setup
   - Integration into CI/CD pipeline

2. **Air-Gapped Deployment:** The primary use case is air-gapped clinical environments where:
   - Administrators manually approve software
   - SmartScreen warnings are expected and manageable
   - Internal software distribution bypasses public SmartScreen checks

3. **Testing Phase:** Current releases are for internal testing only

### Impact Assessment

| Impact | Severity | Mitigation |
|--------|----------|------------|
| SmartScreen Warning | Low | Users click "More info" → "Run anyway" |
| "Unknown Publisher" | Low | Expected for internal tools |
| Tampering Risk | Medium | SHA256 checksums provided for verification |
| Enterprise Deployment | Medium | SCCM/Intune can bypass SmartScreen |

## Security Without Code Signing

### Current Protections

1. **Installer Integrity:**
   - SHA256 checksums published in `INSTALLER_MANIFEST.md`
   - Verification script: `scripts/verify_installer.py`
   - Users can verify installer before execution

2. **Runtime Verification:**
   - `scripts/verify_runtime.py` checks Python runtime integrity
   - `scripts/verify_models.py` validates model file checksums

3. **Air-Gapped Distribution:**
   - Physical media or secure internal network transfer
   - Checksum verification at deployment time

### Recommended Security Practices

For deployment without code signing:

```powershell
# 1. Verify installer checksum before installation
$expectedHash = "abcd1234..."  # From INSTALLER_MANIFEST.md
$actualHash = (Get-FileHash OMSAT-C-1.0.15-setup.exe -Algorithm SHA256).Hash

if ($actualHash -eq $expectedHash) {
    Write-Host "Installer verified - safe to proceed"
} else {
    Write-Host "WARNING: Installer checksum mismatch!"
    exit 1
}

# 2. Install
.\OMSAT-C-1.0.15-setup.exe /S

# 3. Verify installation
.\scripts\test_install.ps1 -InstallerPath ".\OMSAT-C-1.0.15-setup.exe"
```

## Future Code Signing Implementation

### Certificate Options

#### Option 1: Standard Code Signing Certificate

**Provider:** DigiCert, Sectigo, GlobalSign  
**Cost:** ~$200-400/year  
**Validation:** Organization validation (1-3 days)  
**Pros:**
- Lower cost
- Faster issuance
- Removes "Unknown Publisher" warning

**Cons:**
- Still triggers SmartScreen until reputation is established
- Reputation building takes time/downloads

#### Option 2: Extended Validation (EV) Code Signing Certificate

**Provider:** DigiCert, Sectigo, GlobalSign  
**Cost:** ~$600-800/year  
**Validation:** Extended validation (3-10 days)  
**Pros:**
- Immediate SmartScreen reputation
- Highest trust level
- Required for kernel-mode drivers (not needed for OMSAT-C)

**Cons:**
- Higher cost
- Longer validation process
- Requires hardware token/HSM

**Recommendation:** Option 1 (Standard) is sufficient for OMSAT-C

### Implementation Steps

#### Step 1: Certificate Acquisition

```powershell
# Estimated timeline: 1-2 weeks

1. Choose certificate provider (DigiCert recommended)
2. Submit organization documentation:
   - Business registration
   - D-U-N-S number
   - Organization phone listing
3. Complete validation calls
4. Receive certificate (software token or download)
5. Install certificate on build machine
```

#### Step 2: Build Integration

**electron-builder Configuration:**

```yaml
# electron-builder.yml additions
win:
  target:
    - nsis
  signingHashAlgorithms:
    - sha256
  certificateFile: ${env.WIN_CSC_LINK}  # Path to .pfx
  certificatePassword: ${env.WIN_CSC_KEY_PASSWORD}  # Secure password
  publisherName: "Your Organization Name"
  verifyUpdateCodeSignature: true
```

**Environment Variables:**

```powershell
# On build machine
$env:WIN_CSC_LINK = "C:\certs\code-signing.pfx"
$env:WIN_CSC_KEY_PASSWORD = "secure-password-here"  # Use Azure Key Vault or similar
```

**Azure Key Vault Integration (Recommended):**

```yaml
# electron-builder.yml for Azure Key Vault
win:
  certificateSubjectName: "Your Organization Name"
  # Certificate pulled from Azure Key Vault during build
```

#### Step 3: CI/CD Pipeline

**GitHub Actions Example:**

```yaml
# .github/workflows/build-signed.yml
name: Build Signed Installer

on:
  release:
    types: [created]

jobs:
  build:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4
      
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          
      - name: Install dependencies
        run: npm ci
        
      - name: Import certificate
        run: |
          $password = ConvertTo-SecureString -String ${{ secrets.CERT_PASSWORD }} -Force -AsPlainText
          Import-PfxCertificate -FilePath ${{ secrets.CERT_PATH }} -CertStoreLocation Cert:\CurrentUser\My -Password $password
          
      - name: Build signed installer
        run: npm run build:installer
        env:
          WIN_CSC_LINK: ${{ secrets.CERT_PATH }}
          WIN_CSC_KEY_PASSWORD: ${{ secrets.CERT_PASSWORD }}
          
      - name: Upload signed installer
        uses: actions/upload-artifact@v4
        with:
          name: signed-installer
          path: radiology-electron/release/*/OMSAT-C-*.exe
```

#### Step 4: Signature Verification

```powershell
# Verify signature after build
$signature = Get-AuthenticodeSignature -FilePath ".\OMSAT-C-1.0.15-setup.exe"

if ($signature.Status -eq "Valid") {
    Write-Host "✓ Signature valid"
    Write-Host "  Signed by: $($signature.SignerCertificate.Subject)"
    Write-Host "  Timestamp: $($signature.TimeStamperCertificate.NotAfter)"
} else {
    Write-Host "✗ Signature invalid: $($signature.Status)"
    exit 1
}
```

### Cost Breakdown

| Item | One-Time | Annual | Notes |
|------|----------|--------|-------|
| Standard Code Signing Cert | - | $300 | DigiCert |
| HSM Token | $150 | - | SafeNet eToken |
| Azure Key Vault | - | $60 | Standard tier |
| **Total First Year** | **$150** | **$360** | |
| **Subsequent Years** | - | **$360** | |

### Timeline

| Phase | Duration | Activities |
|-------|----------|------------|
| Planning | 1 week | Choose provider, gather docs |
| Validation | 1-2 weeks | Organization verification |
| Setup | 3-5 days | Certificate install, build integration |
| Testing | 1 week | Test signed builds, verify SmartScreen |
| Deployment | Ongoing | Use signed builds for all releases |
| **Total** | **4-6 weeks** | |

## Security Roadmap

### v1.0.x (Current)
- ✅ SHA256 checksums for all artifacts
- ✅ Air-gapped deployment support
- ✅ Runtime integrity verification
- ⬜ Code signing (deferred)

### v1.1.x (Planned)
- ⬜ Code signing implementation
- ⬜ Automated signature verification in CI
- ⬜ Signed update mechanism
- ⬜ Security audit documentation

### v2.0.x (Future)
- ⬜ FIPS 140-2 compliance evaluation
- ⬜ HIPAA security assessment
- ⬜ Penetration testing
- ⬜ SOC 2 Type II consideration

## Appendix: Commands Reference

### signtool (Windows SDK)

```powershell
# Sign an executable
signtool sign /f certificate.pfx /p password /tr http://timestamp.digicert.com /td sha256 /fd sha256 OMSAT-C.exe

# Verify signature
signtool verify /pa OMSAT-C.exe

# Add timestamp
signtool timestamp /tr http://timestamp.digicert.com /td sha256 OMSAT-C.exe
```

### osslsigncode (Linux/Mac)

```bash
# Convert certificate for osslsigncode
openssl pkcs12 -in certificate.pfx -out certificate.pem -nodes

# Sign executable
osslsigncode sign -certs certificate.pem -key key.pem -n "OMSAT-C" -i https://example.com -t http://timestamp.digicert.com -in unsigned.exe -out signed.exe
```

### PowerShell Alternative

```powershell
# Using Set-AuthenticodeSignature
$cert = Get-PfxCertificate -FilePath certificate.pfx
Set-AuthenticodeSignature -FilePath OMSAT-C.exe -Certificate $cert -TimestampServer "http://timestamp.digicert.com"
```

## Decision Log

| Date | Decision | Rationale | Reversible |
|------|----------|-----------|------------|
| 2026-03-01 | Defer code signing to v1.1.x | Timeline constraints, air-gapped use case | Yes |
| 2026-03-01 | Use SHA256 checksums as interim solution | Provides integrity verification | N/A |
| 2026-03-01 | Standard (not EV) certificate for future | Sufficient for application needs | Yes |

## Contact

For questions about code signing implementation:
- Document: This file
- Related: `docs/SECURITY.md` (when created)
- Process: Follow organization's certificate procurement process
