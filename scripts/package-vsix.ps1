# Build a VSIX without @vscode/vsce (works on older Node).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

Write-Host "Building…"
npm run build

$pkg = Get-Content package.json -Raw | ConvertFrom-Json
$name = $pkg.name
$version = $pkg.version
$vsixName = "$name-$version.vsix"
$stage = Join-Path $env:TEMP "grok-code-vsix-$([guid]::NewGuid().ToString('n'))"
$extDir = Join-Path $stage "extension"

New-Item -ItemType Directory -Force -Path $extDir | Out-Null

$include = @(
  "package.json",
  "README.md",
  "LICENSE",
  "dist",
  "media"
)

foreach ($item in $include) {
  $src = Join-Path $root $item
  $dst = Join-Path $extDir $item
  if (Test-Path $src -PathType Container) {
    Copy-Item -Recurse -Force $src $dst
  } elseif (Test-Path $src) {
    $parent = Split-Path $dst -Parent
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Copy-Item -Force $src $dst
  }
}

# Strip source maps from package (optional size win)
Get-ChildItem -Path $extDir -Recurse -Filter *.map | Remove-Item -Force

$manifest = @"
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="$($pkg.name)" Version="$($pkg.version)" Publisher="$($pkg.publisher)" />
    <DisplayName>$($pkg.displayName)</DisplayName>
    <Description xml:space="preserve">$($pkg.description)</Description>
    <Tags>grok,ai,chat,agent</Tags>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="$($pkg.engines.vscode)" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
"@

$types = @"
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".txt" ContentType="text/plain"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".css" ContentType="text/css"/>
  <Default Extension=".png" ContentType="image/png"/>
  <Default Extension=".svg" ContentType="image/svg+xml"/>
  <Default Extension=".ts" ContentType="video/mp2t"/>
  <Default Extension=".map" ContentType="application/json"/>
</Types>
"@

$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[System.IO.File]::WriteAllText((Join-Path $stage "extension.vsixmanifest"), $manifest, $utf8NoBom)
[System.IO.File]::WriteAllText((Join-Path $stage "[Content_Types].xml"), $types, $utf8NoBom)

$out = Join-Path $root $vsixName
if (Test-Path $out) { Remove-Item $out -Force }

# Zip requires .NET compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $out)

Remove-Item -Recurse -Force $stage

# Keep the repo root tidy: only the newest VSIX stays in root; older ones → vsix-archive/
$archiveDir = Join-Path $root "vsix-archive"
if (-not (Test-Path $archiveDir)) {
  New-Item -ItemType Directory -Force -Path $archiveDir | Out-Null
}
Get-ChildItem -Path $root -Filter "grok-code-*.vsix" -File | Where-Object {
  $_.FullName -ne $out
} | ForEach-Object {
  $dest = Join-Path $archiveDir $_.Name
  if (Test-Path $dest) { Remove-Item $dest -Force }
  Move-Item -Force $_.FullName $dest
  Write-Host "Archived $($_.Name) → vsix-archive\"
}

Write-Host "Created $out"
Get-Item $out | Format-List Name, Length, FullName
