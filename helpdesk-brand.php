<?php
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function brandResponse($status, $data)
{
    http_response_code($status);
    echo json_encode($data);
    exit;
}

$directory = __DIR__ . '/.helpdesk-brands';
$method = $_SERVER['REQUEST_METHOD'];
$slugPattern = '/\A[\p{L}\p{M}\p{N}]+(?:-[\p{L}\p{M}\p{N}]+)*\z/u';

if ($method === 'GET') {
    $slug = $_GET['slug'] ?? '';
    if (!is_string($slug) || strlen($slug) > 220 || !preg_match($slugPattern, $slug)) {
        brandResponse(400, ['error' => 'Invalid branding link.']);
    }
    $payload = @file_get_contents("$directory/$slug.txt");
    if ($payload === false) {
        brandResponse(404, ['error' => 'Branding link not found.']);
    }
    brandResponse(200, ['payload' => $payload]);
}

if ($method !== 'POST') {
    header('Allow: GET, POST');
    brandResponse(405, ['error' => 'Method not allowed.']);
}

$data = json_decode(file_get_contents('php://input', false, null, 0, 1402048), true);
$name = $data['name'] ?? null;
$payload = $data['payload'] ?? null;
if (!is_string($name) || strlen($name) > 200 || !is_string($payload)
    || strlen($payload) > 1400000 || !preg_match('/\A[A-Za-z0-9_-]+\z/', $payload)) {
    brandResponse(400, ['error' => 'Invalid branding details.']);
}

$base = trim(preg_replace('/[^\p{L}\p{M}\p{N}]+/u', '-', strtolower($name)), '-');
$base = $base ?: 'helpdesk';
if (!is_dir($directory) && !@mkdir($directory, 0750) && !is_dir($directory)) {
    brandResponse(503, ['error' => 'Branding storage is unavailable.']);
}

$lock = @fopen("$directory/.lock", 'c');
if (!$lock || !flock($lock, LOCK_EX)) {
    brandResponse(503, ['error' => 'Branding storage is unavailable.']);
}

$slug = $base;
for ($suffix = 2; is_file("$directory/$slug.txt"); $suffix++) {
    if (file_get_contents("$directory/$slug.txt") === $payload) {
        brandResponse(200, ['slug' => $slug]);
    }
    $slug = "$base-$suffix";
}

$temporary = tempnam($directory, 'brand-');
if ($temporary === false || file_put_contents($temporary, $payload) !== strlen($payload)
    || !rename($temporary, "$directory/$slug.txt")) {
    if ($temporary !== false) {
        unlink($temporary);
    }
    brandResponse(503, ['error' => 'Could not create the branding link.']);
}
brandResponse(201, ['slug' => $slug]);
