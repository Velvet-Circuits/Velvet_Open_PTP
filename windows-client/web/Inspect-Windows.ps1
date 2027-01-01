# Read-only system inventory. Never starts/stops a service or changes timing.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
    $who = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    $warnings=@(); $preflight=$true; $adapters=@(); $listeners=@(); $ptpd=@(); $w32time=$null
    try { $adapters = @(Get-NetAdapter -IncludeHidden | ForEach-Object {
        [pscustomobject]@{ guid=([Guid]$_.InterfaceGuid).ToString('B').ToUpperInvariant(); name=$_.Name; description=$_.InterfaceDescription; status=[string]$_.Status; driver=[string]$_.DriverVersion; speed=[string]$_.LinkSpeed }
    }) } catch {
        $preflight=$false; $warnings+=('Get-NetAdapter unavailable: '+$_.Exception.Message)
        try { $adapters=@([System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | ForEach-Object { [pscustomobject]@{guid=([Guid]$_.Id).ToString('B').ToUpperInvariant();name=$_.Name;description=$_.Description;status=[string]$_.OperationalStatus;driver=$null;speed=([string]$_.Speed+' bit/s')} }) } catch { $warnings+=('Fallback adapter inventory unavailable: '+$_.Exception.Message) }
    }
    try { $listeners = @(Get-NetUDPEndpoint | Where-Object { $_.LocalPort -in 319,320 } | ForEach-Object {
        $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
        [pscustomobject]@{ address=$_.LocalAddress; port=$_.LocalPort; pid=$_.OwningProcess; process=[string]$p.ProcessName }
    }) } catch {
        $preflight=$false; $warnings+=('UDP ownership query unavailable: '+$_.Exception.Message)
        try { $listeners=@([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveUdpListeners() | Where-Object { $_.Port -in 319,320 } | ForEach-Object { [pscustomobject]@{address=[string]$_.Address;port=$_.Port;pid=$null;process=$null} }) } catch { $warnings+=('Fallback listener inventory unavailable: '+$_.Exception.Message) }
    }
    try { $w32time=[string](Get-Service W32Time -ErrorAction Stop).Status } catch {$warnings+=('Windows Time query unavailable: '+$_.Exception.Message)}
    try { $ptpd=@(Get-Process -ErrorAction Stop | Where-Object {$_.ProcessName -eq 'ptpd'} | ForEach-Object {$_.Id}) } catch {$preflight=$false;$warnings+=('Process inventory unavailable: '+$_.Exception.Message)}
    $probe = $null
    try {
        Add-Type @'
using System.Runtime.InteropServices;
public static class VelvetClockRead {
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetSystemTimeAdjustment(out uint adj, out uint inc, out bool disabled);
}
'@
        [uint32]$a=0; [uint32]$i=0; [bool]$d=$false
        if ([VelvetClockRead]::GetSystemTimeAdjustment([ref]$a,[ref]$i,[ref]$d)) {
            $ppm = if (-not $d -and $i -ne 0) { (([double]$a/$i)-1)*1000000 } else { $null }
            $probe=[pscustomobject]@{ adjustment=$a; increment=$i; disabled=$d; ppm=$ppm }
        }
    } catch { $probe=$null }
    $ntpConfig=$null
    try {
        $ntp=Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\W32Time\Parameters'
        $ntpConfig=[pscustomobject]@{type=[string]$ntp.Type;peers=[string]$ntp.NtpServer;policyPresent=(Test-Path -LiteralPath 'HKLM:\SOFTWARE\Policies\Microsoft\W32Time')}
    } catch { $warnings+=('Windows Time configuration unavailable: '+$_.Exception.Message) }
    [pscustomobject]@{ ntpConfig=$ntpConfig; sampledAt=[DateTime]::UtcNow.ToString('o'); elevated=$who.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); adapters=$adapters; listeners=$listeners; ptpd=$ptpd; w32time=$w32time; clock=$probe; preflightAvailable=$preflight; warnings=$warnings } | ConvertTo-Json -Depth 5 -Compress
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
