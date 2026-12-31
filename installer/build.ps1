# Makes vector-ai-Setup.exe. The .NET files come from this computer and are packed in, so the other computer needs nothing installed first.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot; $out = "$root\obj\setup"
$net = if ($env:DOTNET_ROOT) { $env:DOTNET_ROOT } else { "$env:ProgramFiles\dotnet" }
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
dotnet publish "$root\FuryVector.csproj" -c Release --self-contained false -p:DebugType=none -p:AppHostDotNetSearch=AppRelative -p:AppHostRelativeDotNet=dotnet -o $out --nologo -v q
if ($LASTEXITCODE) { throw 'publish failed' }
$v = (Get-ChildItem "$net\shared\Microsoft.WindowsDesktop.App" -Directory -Filter '10.0.*' | Sort-Object { [version]$_.Name } | Select-Object -Last 1).Name
foreach ($d in "host\fxr\$v", "shared\Microsoft.NETCore.App\$v", "shared\Microsoft.WindowsDesktop.App\$v") { Copy-Item "$net\$d" "$out\dotnet\$d" -Recurse -Force }
Copy-Item "$net\LICENSE.txt", "$net\ThirdPartyNotices.txt" "$out\dotnet"
$compiler = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source
if (-not $compiler) {
    $compiler = @(
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
        "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
        "$env:ProgramFiles\Inno Setup 6\ISCC.exe"
    ) | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $compiler) { throw 'Inno Setup 6 compiler (ISCC.exe) was not found' }
& $compiler /Qp "/DVersion=$(([xml](Get-Content "$root\FuryVector.csproj")).Project.PropertyGroup.Version)" "$PSScriptRoot\setup.iss"
if ($LASTEXITCODE) { throw 'installer failed' }
