<?php

namespace Socket\Core\Storage;

use Socket\Core\Fail;
use Socket\Core\Project;

/** Makes smaller copies of pictures, and keeps them so that each is made once. */
final class Images
{
    private const CACHE_FILES = 5000;

    public function __construct(private Project $project) {}

    /** @param array<string,mixed> $wanted @return ?array{width:int,height:int,resize:string,quality:int,format:string} */
    public static function read(array $wanted): ?array
    {
        $side = function (string $name) use ($wanted): int {
            $value = $wanted[$name] ?? null;
            if ($value === null || $value === '') {
                return 0;
            }
            if (! is_numeric($value) || $value < 1 || $value > 2500) {
                throw new Fail(400, 'invalid_transformation', "{$name} must be between 1 and 2500");
            }

            return (int) $value;
        };
        $width = $side('width');
        $height = $side('height');
        $quality = isset($wanted['quality']) && $wanted['quality'] !== '' ? (int) $wanted['quality'] : 80;
        if ($quality < 20 || $quality > 100) {
            throw new Fail(400, 'invalid_transformation', 'quality must be between 20 and 100');
        }
        $resize = (string) ($wanted['resize'] ?? 'cover');
        if (! in_array($resize, ['cover', 'contain', 'fill'], true)) {
            throw new Fail(400, 'invalid_transformation', 'resize is cover, contain or fill');
        }
        if ($width === 0 && $height === 0 && ! isset($wanted['quality']) && ! isset($wanted['format'])) {
            return null;
        }

        return ['width' => $width, 'height' => $height, 'resize' => $resize, 'quality' => $quality, 'format' => (string) ($wanted['format'] ?? '')];
    }

    /** @param \Closure():array{0:string,1:bool} $source where to read it, and whether that is only for now @return array{0:string,1:string} the path of the picture and its type */
    public function get(\Closure $source, string $version, string $type, array $how, bool $webp): array
    {
        if (! in_array($type, ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/bmp'], true)) {
            throw new Fail(400, 'invalid_request', 'Only pictures can be resized');
        }
        if (! function_exists('imagecreatefromstring')) {
            throw new Fail(422, 'invalid_request', 'PHP on this server has no image library (GD)');
        }
        $target = $how['format'] === 'origin' || ! $webp || ! function_exists('imagewebp') ? ($type === 'image/bmp' || $type === 'image/avif' ? 'image/png' : $type) : 'image/webp';
        $folder = (new Disk($this->project))->folder('cache/images');
        $path = $folder.'/'.hash('sha256', $version.json_encode($how).$target);
        if (is_file($path)) {
            return [$path, $target];
        }
        [$source, $passing] = $source();
        try {
            $this->make($source, $type, $how, $target, $path);
        } finally {
            $passing && @unlink($source);
        }
        $this->tidy($folder);

        return [$path, $target];
    }

    private function make(string $source, string $type, array $how, string $target, string $path): void
    {
        $size = @getimagesize($source);
        if ($size === false) {
            throw new Fail(400, 'invalid_request', 'The picture could not be read');
        }
        // A small file can hold a huge picture. It is refused before any memory goes to it.
        if ($size[0] * $size[1] > 40_000_000 || ! $this->fits($size[0] * $size[1] * 5)) {
            throw new Fail(400, 'invalid_request', 'The picture is too large to resize on this server');
        }
        $image = @imagecreatefromstring((string) file_get_contents($source));
        if ($image === false) {
            throw new Fail(400, 'invalid_request', 'The picture could not be read');
        }
        if ($type === 'image/jpeg' && function_exists('exif_read_data')) {
            $turn = @exif_read_data($source)['Orientation'] ?? 1;
            $image = match ($turn) {
                3 => imagerotate($image, 180, 0), 6 => imagerotate($image, -90, 0), 8 => imagerotate($image, 90, 0), default => $image
            };
        }
        $image = $this->resize($image, $how);
        $temporary = (new Disk($this->project))->temporary();
        $done = match ($target) {
            'image/webp' => imagewebp($image, $temporary, $how['quality']),
            'image/jpeg' => imagejpeg($image, $temporary, $how['quality']),
            'image/gif' => imagegif($image, $temporary),
            default => imagepng($image, $temporary, 6),
        };
        if (! $done) {
            @unlink($temporary);
            throw new Fail(500, 'internal', 'The picture could not be made');
        }
        rename($temporary, $path);
    }

    private function fits(int $bytes): bool
    {
        $limit = trim((string) ini_get('memory_limit'));
        if ($limit === '' || $limit === '-1') {
            return true;
        }
        $most = (int) $limit * (['k' => 1024, 'm' => 1024 ** 2, 'g' => 1024 ** 3][strtolower(substr($limit, -1))] ?? 1);

        return memory_get_usage() + $bytes < $most * 0.9;
    }

    private function resize(\GdImage $image, array $how): \GdImage
    {
        $w = imagesx($image);
        $h = imagesy($image);
        $width = $how['width'] ?: ($how['height'] ? (int) max(1, round($w * $how['height'] / $h)) : $w);
        $height = $how['height'] ?: ($how['width'] ? (int) max(1, round($h * $how['width'] / $w)) : $h);
        [$x, $y, $sw, $sh] = [0, 0, $w, $h];
        if ($how['resize'] === 'contain') {
            $scale = min($width / $w, $height / $h);
            $width = (int) max(1, round($w * $scale));
            $height = (int) max(1, round($h * $scale));
        } elseif ($how['resize'] === 'cover' && $how['width'] && $how['height']) {
            $scale = max($width / $w, $height / $h);
            $sw = (int) max(1, round($width / $scale));
            $sh = (int) max(1, round($height / $scale));
            $x = intdiv($w - $sw, 2);
            $y = intdiv($h - $sh, 2);
        }
        $result = imagecreatetruecolor($width, $height);
        imagealphablending($result, false);
        imagesavealpha($result, true);
        imagefill($result, 0, 0, imagecolorallocatealpha($result, 0, 0, 0, 127));
        imagecopyresampled($result, $image, 0, 0, $x, $y, $width, $height, $sw, $sh);

        return $result;
    }

    /** Anybody can ask for any size, so the folder is kept small */
    private function tidy(string $folder): void
    {
        if (random_int(1, 50) !== 1) {
            return;
        }
        $files = glob($folder.'/*') ?: [];
        if (count($files) > self::CACHE_FILES) {
            usort($files, fn ($a, $b) => filemtime($a) <=> filemtime($b));
            foreach (array_slice($files, 0, intdiv(self::CACHE_FILES, 2)) as $file) {
                @unlink($file);
            }
        }
    }
}
