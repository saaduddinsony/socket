<?php

namespace Socket\Core\Ai\Knowledge;

/** A picture as the models take it */
final class Picture
{
    private const TYPES = [IMAGETYPE_PNG => 'image/png', IMAGETYPE_JPEG => 'image/jpeg', IMAGETYPE_WEBP => 'image/webp', IMAGETYPE_GIF => 'image/gif'];

    /** @return array{0:string,1:string} the picture and its kind, made smaller where it is larger than a model looks at */
    public static function fit(string $data): array
    {
        $about = @getimagesizefromstring($data);
        $type = self::TYPES[$about[2] ?? 0] ?? throw new Unreadable('This is not a picture that can be read, or it is damaged');
        [$wide, $high] = $about;
        $much = max($wide, $high);
        if ((strlen($data) <= 4_000_000 && $much <= 3000) || ! function_exists('imagecreatefromstring') || $wide * $high * 5 + 40_000_000 > Reader::left()) {
            return strlen($data) <= 18_000_000 ? [$data, $type] : throw new Unreadable('This picture is too large. Make it smaller, and upload it again.');
        }
        $picture = @imagecreatefromstring($data);
        if ($picture === false) {
            throw new Unreadable('This picture is damaged');
        }
        if ($much > 2400) {
            $picture = imagescale($picture, max(1, (int) round($wide * 2400 / $much)), max(1, (int) round($high * 2400 / $much))) ?: $picture;
        }
        $flat = imagecreatetruecolor(imagesx($picture), imagesy($picture));
        imagefill($flat, 0, 0, imagecolorallocate($flat, 255, 255, 255));
        imagecopy($flat, $picture, 0, 0, 0, 0, imagesx($picture), imagesy($picture));
        ob_start();
        imagejpeg($flat, null, 88);

        return [(string) ob_get_clean(), 'image/jpeg'];
    }
}
