<?php
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function graph_request($url, $headers, $body = null) {
    $curl = curl_init($url);
    curl_setopt_array($curl, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_CONNECTTIMEOUT => 4,
        CURLOPT_TIMEOUT => 8,
    ]);
    if ($body !== null) {
        curl_setopt($curl, CURLOPT_POSTFIELDS, http_build_query($body));
    }
    $response = curl_exec($curl);
    $status = curl_getinfo($curl, CURLINFO_HTTP_CODE);
    curl_close($curl);
    if ($status !== 200 || !is_string($response)) {
        throw new RuntimeException('Calendar request failed.');
    }
    return json_decode($response, true, 512, JSON_THROW_ON_ERROR);
}

if ($_SERVER['REQUEST_METHOD'] !== 'GET') {
    http_response_code(405);
    echo '{"error":"Method not allowed."}';
    exit;
}

// Configure these on the server for the booking mailbox.
$tenant = getenv('HELPDESK_OUTLOOK_TENANT');
$client = getenv('HELPDESK_OUTLOOK_CLIENT');
$secret = getenv('HELPDESK_OUTLOOK_SECRET');
$mailbox = getenv('HELPDESK_OUTLOOK_MAILBOX');
if (!$tenant && !$client && !$secret && !$mailbox) {
    echo '{"source":"unconfigured","busy":[]}';
    exit;
}

try {
    if (!$tenant || !$client || !$secret || !$mailbox) {
        throw new RuntimeException('Incomplete calendar configuration.');
    }
    $token = graph_request('https://login.microsoftonline.com/' . rawurlencode($tenant) . '/oauth2/v2.0/token',
        ['Content-Type: application/x-www-form-urlencoded'], [
            'grant_type' => 'client_credentials',
            'client_id' => $client,
            'client_secret' => $secret,
            'scope' => 'https://graph.microsoft.com/.default',
        ])['access_token'];
    $url = 'https://graph.microsoft.com/v1.0/users/' . rawurlencode($mailbox) . '/calendar/calendarView?' . http_build_query([
        'startDateTime' => gmdate('c', time() - 86400),
        'endDateTime' => gmdate('c', time() + 63 * 86400),
        '$select' => 'start,end,showAs,isCancelled',
        '$top' => 250,
    ]);
    $busy = [];
    for ($page = 0; $url; $page++) {
        if ($page >= 10 || strpos($url, 'https://graph.microsoft.com/v1.0/') !== 0) {
            throw new RuntimeException('Invalid calendar page.');
        }
        $result = graph_request($url, ['Authorization: Bearer ' . $token, 'Prefer: outlook.timezone="UTC"']);
        foreach ($result['value'] as $event) {
            if ($event['isCancelled'] || $event['showAs'] === 'free') {
                continue;
            }
            $start = new DateTimeImmutable($event['start']['dateTime'], new DateTimeZone('UTC'));
            $end = new DateTimeImmutable($event['end']['dateTime'], new DateTimeZone('UTC'));
            $busy[] = [$start->getTimestamp() * 1000, $end->getTimestamp() * 1000];
        }
        $url = $result['@odata.nextLink'] ?? null;
    }
    echo json_encode(['source' => 'outlook', 'busy' => $busy], JSON_THROW_ON_ERROR);
} catch (Throwable $error) {
    http_response_code(503);
    echo '{"error":"Outlook availability is temporarily unavailable."}';
}
