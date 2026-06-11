$baseDir  = "C:\Users\fink5\Desktop\wizz"
$cacheDir = "$baseDir\cache"
$logsDir  = "$baseDir\logs"
$cacheFile  = "$cacheDir\flight_pairs_cache.json"
$latestFile = "$baseDir\delays_latest.json"
$logFile    = "$baseDir\delays_log.json"
$version    = "28.10.1"
$throttle   = 40

New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
New-Item -ItemType Directory -Force -Path $logsDir  | Out-Null

$transcriptFile = "$logsDir\run_$(Get-Date -Format 'yyyy-MM-dd_HH-mm').log"
Start-Transcript -Path $transcriptFile -Append | Out-Null

$now      = Get-Date
$today    = $now.ToString("yyyy-MM-dd")
$tomorrow = $now.AddDays(1).ToString("yyyy-MM-dd")
$cutoff   = $now.AddHours(24)

Write-Host "========================================"
Write-Host "  Wizz Delay Monitor"
Write-Host "  $($now.ToString('yyyy-MM-dd HH:mm:ss'))"
Write-Host "========================================"

$iataCodes = Get-Content "$baseDir\iata_codes.json" | ConvertFrom-Json

# ── STEP 1: Refresh flight pairs cache (every 60 minutes) ────────────────────
$cacheAge = 9999
if (Test-Path $cacheFile) {
    $cacheAge = ($now - (Get-Item $cacheFile).LastWriteTime).TotalMinutes
}

if ($cacheAge -gt 60) {
    Write-Host "`n[1/3] Cache expired – fetching flights for $today & $tomorrow..."

    $fetchScript = {
        param($code, $date, $ver)
        try {
            $body = "{`"departureStations`":[`"$code`"],`"arrivalStations`":null,`"stdPlan`":null,`"isReturnFlight`":false,`"tripDuration`":`"anytime`",`"pax`":1,`"dateFilterType`":`"Exact`",`"departureDate`":`"$date`",`"returnDate`":null}"
            $resp = Invoke-RestMethod `
                -Uri "https://be.wizzair.com/$ver/Api/search/SmartSearchCheapFlightsV2" `
                -Method POST -Body $body -ContentType "application/json" `
                -Headers @{ "user-agent"="Mozilla/5.0 (Windows NT 10.0; Win64; x64)"; "origin"="https://www.wizzair.com"; "sec-fetch-site"="same-site"; "sec-fetch-mode"="cors" } `
                -TimeoutSec 15 -ErrorAction Stop
            $out = @()
            foreach ($item in $resp.items) {
                if ($item.outboundFlight) {
                    $f = $item.outboundFlight
                    $out += "$($f.departureStation)|$($f.arrivalStation)|$($f.std)"
                }
            }
            return $out
        } catch { return @() }
    }

    $pool = [RunspaceFactory]::CreateRunspacePool(1, $throttle)
    $pool.Open()
    $jobs = [System.Collections.Generic.List[hashtable]]::new()

    foreach ($date in @($today, $tomorrow)) {
        foreach ($code in $iataCodes) {
            $ps = [PowerShell]::Create()
            $ps.RunspacePool = $pool
            [void]$ps.AddScript($fetchScript).AddArgument($code).AddArgument($date).AddArgument($version)
            $jobs.Add(@{ PS = $ps; Handle = $ps.BeginInvoke() })
        }
    }

    $raw = [System.Collections.Generic.List[string]]::new()
    $done = 0
    foreach ($job in $jobs) {
        $res = $job.PS.EndInvoke($job.Handle)
        $job.PS.Dispose()
        $done++
        if ($done % 200 -eq 0) { Write-Host "  Collected $done/$($jobs.Count)..." }
        foreach ($r in $res) { if ($r) { $raw.Add($r) } }
    }
    $pool.Close(); $pool.Dispose()

    $allPairs = $raw | Sort-Object -Unique | ForEach-Object {
        $p = $_ -split "\|"
        [PSCustomObject]@{ dep = $p[0]; arr = $p[1]; std = $p[2] }
    }

    $allPairs | ConvertTo-Json -Depth 3 | Set-Content $cacheFile -Encoding UTF8
    Write-Host "[1/3] Cached $($allPairs.Count) flight pairs"
} else {
    $allPairs = Get-Content $cacheFile -Raw | ConvertFrom-Json
    Write-Host "[1/3] Cache OK ($([math]::Round($cacheAge,0)) min old) – $($allPairs.Count) pairs loaded"
}

# ── STEP 2: Filter to next 24 hours ──────────────────────────────────────────
$pairsNext24h = $allPairs | Where-Object {
    try { $std = [datetime]$_.std; $std -ge $now -and $std -le $cutoff }
    catch { $false }
}

$uniqueRoutes = $pairsNext24h |
    Group-Object { "$($_.dep)|$($_.arr)" } |
    ForEach-Object { $_.Group[0] }

Write-Host "[2/3] $($pairsNext24h.Count) flights in next 24h → $($uniqueRoutes.Count) unique routes to check"

# ── STEP 3: Parallel delay check ─────────────────────────────────────────────
Write-Host "[3/3] Running parallel delay check ($throttle threads)..."

$delayScript = {
    param($dep, $arr, $ver)
    try {
        $resp = Invoke-RestMethod `
            -Uri "https://be.wizzair.com/$ver/Api/asset/flightinformation" `
            -Method POST `
            -Body "{`"departureIATA`":`"$dep`",`"arrivalIATA`":`"$arr`"}" `
            -ContentType "application/json" `
            -Headers @{ "user-agent"="Mozilla/5.0 (Windows NT 10.0; Win64; x64)"; "origin"="https://www.wizzair.com" } `
            -TimeoutSec 15 -ErrorAction Stop
        return $resp.flightInformationResponseItems
    } catch { return @() }
}

$pool2 = [RunspaceFactory]::CreateRunspacePool(1, $throttle)
$pool2.Open()
$jobs2 = [System.Collections.Generic.List[hashtable]]::new()

foreach ($route in $uniqueRoutes) {
    $ps = [PowerShell]::Create()
    $ps.RunspacePool = $pool2
    [void]$ps.AddScript($delayScript).AddArgument($route.dep).AddArgument($route.arr).AddArgument($version)
    $jobs2.Add(@{ PS = $ps; Handle = $ps.BeginInvoke() })
}

$allInfo = [System.Collections.Generic.List[object]]::new()
$d = 0
foreach ($job in $jobs2) {
    $res = $job.PS.EndInvoke($job.Handle)
    $job.PS.Dispose()
    $d++
    if ($d % 200 -eq 0) { Write-Host "  Collected $d/$($jobs2.Count)..." }
    foreach ($f in $res) { $allInfo.Add($f) }
}
$pool2.Close(); $pool2.Dispose()

# ── Filter: next 24h, delayed > 0 ────────────────────────────────────────────
$validDates = @($today, $tomorrow)

$delayed = $allInfo | Where-Object {
    $opDay = ($_.operationDay -split "T")[0]
    $validDates -contains $opDay -and [int]$_.departureDelayMinutes -gt 0
} | Sort-Object { [int]$_.departureDelayMinutes } -Descending | ForEach-Object {
    [PSCustomObject]@{
        flight       = "W6$($_.flightNumber)"
        from         = $_.departureAirport
        to           = $_.arrivalAirport
        date         = ($_.operationDay -split "T")[0]
        scheduledDep = $_.scheduledDepartureTime
        estimatedDep = $_.estimatedDepartureTime
        actualDep    = $_.actualDepartureTime
        depDelayMin  = [int]$_.departureDelayMinutes
        arrDelayMin  = [int]$_.arrivalDelayMinutes
        status       = $_.flightStatus
    }
}

$delayedArr = @($delayed)

# ── Save results ──────────────────────────────────────────────────────────────
$result = [PSCustomObject]@{
    checkedAt        = $now.ToString("yyyy-MM-dd HH:mm:ss")
    routesChecked    = $uniqueRoutes.Count
    flightsInNext24h = $pairsNext24h.Count
    delayedCount     = $delayedArr.Count
    delays           = $delayedArr
}

# Latest snapshot (always overwritten)
$result | ConvertTo-Json -Depth 6 | Set-Content $latestFile -Encoding UTF8

# Timestamped snapshot
$snapFile = "$logsDir\delays_$($now.ToString('yyyy-MM-dd_HH-mm')).json"
$result | ConvertTo-Json -Depth 6 | Set-Content $snapFile -Encoding UTF8

# Rolling log (last 200 runs)
$logEntry = [PSCustomObject]@{
    timestamp     = $now.ToString("yyyy-MM-dd HH:mm:ss")
    routesChecked = $uniqueRoutes.Count
    delayedCount  = $delayedArr.Count
    delays        = $delayedArr
}
$existingLog = if (Test-Path $logFile) {
    $l = Get-Content $logFile -Raw | ConvertFrom-Json
    if ($l -isnot [array]) { @($l) } else { $l }
} else { @() }

(@($logEntry) + $existingLog) | Select-Object -First 200 |
    ConvertTo-Json -Depth 8 | Set-Content $logFile -Encoding UTF8

# ── Summary ───────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "✅ Done! Checked $($uniqueRoutes.Count) routes | $($delayedArr.Count) delayed flights found"
Write-Host "   → $latestFile"

if ($delayedArr.Count -gt 0) {
    Write-Host ""
    $delayedArr | Format-Table flight, from, to, date, scheduledDep, depDelayMin, arrDelayMin, status -AutoSize
} else {
    Write-Host "   No delays detected."
}

Stop-Transcript | Out-Null
