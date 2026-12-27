<?php

namespace Socket\Core\GraphQl;

/** A query that cannot be answered. The message is for whoever wrote it. */
final class Problem extends \RuntimeException {}
