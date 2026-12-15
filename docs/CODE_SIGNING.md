# Code Signing & Security Plan

## Current Status (v1.0.23 + issue #24 readiness)

**Code signing is NOT yet applied** to installers — the certificate is a
maintainer procurement decision (remediation tracker #26). What IS shipped
since the Electron 44 readiness work (issue #24, audit F-160 / #6 C7-partial):

- **Signing-readiness config**: `radiology-electron/build/afterSign.js` is
  wired as electron-builder's `afterSign` hook. It is a silent no-op unless
  signing environment variables are set, so unsigned local and CI builds are
  byte-for-byte unaffected. When a certificate is configured it logs the
  signed-artifact verification hook-point.
- **Env-driven signing**: electron-builder reads `CSC_LINK` +
  `CSC_KEY_PASSWORD` natively from the environment — no config keys are
  needed, and none are pre-wired (pre-wiring a custom signer would override
  builder-native signing).
- **Binary hardening while unsigned**: `electronFuses` bind the app to its
  ASAR (`onlyLoadAppFromAsar` + `enableEmbeddedAsarIntegrityValidation`),
  disable unused capability surfaces (`runAsNode`,
  `enableNodeCliInspectArguments`, `enableNodeOptionsEnvironmentVariable`),
  and enable cookie encryption; `grantFileProtocolExtraPrivileges`
  deliberately stays enabled because the renderer is served via file://
  into the ASAR. Keeping it enabled grants file:// pages three extra
  privileges (fetch over `file://`, service-worker registration, and
  universal cross-frame access for file:// child frames); this is an
  accepted trade-off, contained today by the sandboxed renderer, the CSP,
  the deny-all navigation guards, and an IPC surface that accepts no
  attacker-controlled file paths. The renderer runs sandboxed.
- `mac.notarize` is explicitly `false` (notarization is impossible without a
  signing identity and is out of scope until procurement lands).

This document outlines: why signing was deferred, the protections that hold
without it, the env-driven flow to activate signing, and the certificate
requirements.

## Windows runtime build verification

The Windows Python bundler checks that Windows PowerShell can run
`Get-AuthenticodeSignature` before it replaces the staged runtime or installs
Python packages. Check the Windows PowerShell installation and its
`Microsoft.PowerShell.Security` module if the build reports
`verifier_unavailable`.

For each copied Visual C++ runtime DLL it checks, the bundler prints an
`OMSAT_SIGNATURE_RECEIPT` JSON line with the file name, SHA-256, verification
tool and result. The standard installer wrapper forwards successful receipts
to its console so they can be kept with the build log. `verified` means the
signature and Microsoft publisher checks passed for the recorded file.
`signature_rejected` and `publisher_rejected` indicate completed checks that
failed. `no_result` indicates that the verifier did not complete a usable
check. `payload_changed` means the bundler could not confirm stable bytes
across the check. All failures stop the build.

The December 12 audit recorded a pip warning that `transformers==4.46.0`
was yanked for a Python 3.8 compatibility problem. The bundler supports
Python 3.10 through 3.13. The audit warning is recorded for dependency review.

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

1. **ASAR integrity binding (electronFuses, issue #24):**
   - The packaged executable refuses to load application code from anywhere
     but the packed ASAR (`onlyLoadAppFromAsar`) and validates the ASAR
     against the integrity data embedded at package time
     (`enableEmbeddedAsarIntegrityValidation`) — tampering with the archive
     breaks the boot instead of executing attacker code.
   - Unused Electron capability surfaces are fused off: `runAsNode`,
     `enableNodeCliInspectArguments`,
     `enableNodeOptionsEnvironmentVariable`.
     `grantFileProtocolExtraPrivileges` deliberately stays ENABLED: the app
     serves its renderer via file:// into the ASAR, and disabling the fuse
     blanks the packaged document load (empirically proven during the
     issue-24 review).
   - The Chromium cookie store is encrypted on disk
     (`enableCookieEncryption`).

2. **Sandboxed renderer (issue #24):** the BrowserWindow runs with
   `sandbox: true`; the preload uses only the sandbox-compatible
   `contextBridge`/`ipcRenderer` subset.

3. **Installer Integrity:**
   - SHA256 checksums in `radiology-electron/release/INSTALLER_MANIFEST.md`, generated at
     release time by `scripts/build_and_verify_installer.py`
     (never committed; ship it alongside the installer so recipients can verify)
   - Verification script: `scripts/verify_installer.py`
   - Users can verify installer before execution

4. **Runtime Verification:**
   - `scripts/verify_runtime.py` checks Python runtime integrity
   - `scripts/verify_models.py` validates model file checksums

5. **Air-Gapped Distribution:**
   - Physical media or secure internal network transfer
   - Checksum verification at deployment time

### Recommended Security Practices

For deployment without code signing:

```powershell
# 1. Verify installer checksum before installation
$expectedHash = "abcd1234..."  # From radiology-electron/release/INSTALLER_MANIFEST.md (generated by scripts/build_and_verify_installer.py)
$actualHash = (Get-FileHash OMSAT-C-1.0.24-setup.exe -Algorithm SHA256).Hash

if ($actualHash -eq $expectedHash) {
    Write-Host "Installer verified - safe to proceed"
} else {
    Write-Host "WARNING: Installer checksum mismatch!"
    exit 1
}

# 2. Install
.\OMSAT-C-1.0.24-setup.exe /S

# 3. Verify installation
.\scripts\test_install.ps1 -InstallerPath ".\OMSAT-C-1.0.24-setup.exe"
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

#### Step 2: Build Integration (env-driven, ready since issue #24)

**electron-builder reads the signing identity from the environment — no
config keys are required and none are pre-wired** (pre-wiring a custom
signer would override builder-native signing for every build that sets the
env):

```powershell
# On the build machine (Windows)
$env:CSC_LINK = "C:\certs\code-signing.pfx"        # path/URL to PFX/P12
$env:CSC_KEY_PASSWORD = "secure-password-here"     # use a secret store
npm run build:installer                            # signs as part of packaging
```

With the env unset, builds behave exactly as before: the `afterSign` hook
(`radiology-electron/build/afterSign.js`) is a silent no-op and the
installers ship unsigned with the checksum-verification flow above.

**afterSign hook:** `build/afterSign.js` runs after pack+sign, before
distributable packaging, and is the plug-in point for installer fingerprint
checks once the certificate exists. Its body only executes when a signing
step actually occurred.

**HSM / EV certificates (hardware token):** set
`win.signtoolOptions.certificateSubjectName` (or `certificateSha1`) in
`electron-builder.yml` at procurement time so signing targets the token's
certificate store entry instead of a PFX file; keep using `CSC_KEY_PASSWORD`
for the token PIN where the provider requires it.

**Cloud signing (Azure):** `win.azureSignOptions` (Azure Trusted Signing) is
the supported cloud path in electron-builder 26; configure it at procurement
time, driven by the same env-secret pattern in CI.

**macOS:** `mac.notarize` is explicitly `false` today. After a Developer ID
identity is procured, flip it per electron-builder's notarization docs (it
requires signing credentials to exist first).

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
          # WIN_CSC_LINK / WIN_CSC_KEY_PASSWORD are the Windows-specific
          # aliases electron-builder also reads; they override the generic
          # CSC_LINK / CSC_KEY_PASSWORD (Step 2) on Windows builds.
          WIN_CSC_LINK: ${{ secrets.CERT_PATH }}
          WIN_CSC_KEY_PASSWORD: ${{ secrets.CERT_PASSWORD }}
          
      - name: Upload signed installer
        uses: actions/upload-artifact@v4
        with:
          name: signed-installer
          path: |
            radiology-electron/release/*/OMSAT-C-*.exe
            radiology-electron/release/INSTALLER_MANIFEST.md
```

#### Step 4: Signature Verification

```powershell
# Verify signature after build
$signature = Get-AuthenticodeSignature -FilePath ".\OMSAT-C-1.0.24-setup.exe"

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
- ✅ ASAR integrity binding + capability fuses (electronFuses, issue #24)
- ✅ Sandboxed renderer (issue #24)
- ✅ Env-driven signing readiness (afterSign hook + CSC env flow, issue #24)
- ⬜ Code signing certificate (maintainer procurement, tracker #26)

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
# Convert certificate for osslsigncode (-nodes writes the PRIVATE KEY
# UNENCRYPTED into certificate.pem — handle it accordingly)
openssl pkcs12 -in certificate.pfx -out certificate.pem -nodes

# Sign executable (the -key file is the private key inside certificate.pem;
# split it out first if your osslsigncode build wants separate PEMs:
#   openssl pkey -in certificate.pem -out key.pem)
osslsigncode sign -certs certificate.pem -key key.pem -n "OMSAT-C" -i https://example.com -t http://timestamp.digicert.com -in unsigned.exe -out signed.exe

# SCRUB the unencrypted key material immediately after the signing run
rm -P certificate.pem key.pem 2>/dev/null || shred -u certificate.pem key.pem 2>/dev/null || rm -f certificate.pem key.pem
```

Never leave the `-nodes`-produced PEM (plaintext private key) on the build
host after the run, and never commit it.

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
| 2026-09-30 | Ship env-driven signing readiness + ASAR-binding fuses + sandbox ahead of the certificate (issue #24, audit F-160) | Hardening must not wait on procurement; readiness config with zero behavior change when env unset | Yes |

## Contact

For questions about code signing implementation:
- Document: This file
- Related: `docs/SECURITY.md` (when created)
- Process: Follow organization's certificate procurement process
