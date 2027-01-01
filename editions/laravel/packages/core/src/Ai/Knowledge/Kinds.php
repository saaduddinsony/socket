<?php

namespace Socket\Core\Ai\Knowledge;

/** The ways to index a document: which table its pieces go to, and which words of a piece are looked in */
final class Kinds
{
    private const ALL = [
        'chunk_embed' => ['table' => 'chunks', 'words' => 'text', 'item' => 'chunk', 'embedding' => 'CHUNK_EMBED_EMBEDDING_MODEL', 'toc' => null, 'things' => 'chunks'],
        'full_document' => ['table' => 'full_documents', 'words' => 'summary', 'item' => 'full_document', 'embedding' => 'FULLDOC_EMBEDDING_MODEL', 'toc' => null, 'things' => 'documents'],
        'page_index' => ['table' => 'page_index_nodes', 'words' => 'text', 'item' => 'page_index_node', 'embedding' => null, 'toc' => 'page_index_toc', 'things' => 'sections'],
        'graph_index' => ['table' => 'graph_index_nodes', 'words' => 'text', 'item' => 'graph_index_node', 'embedding' => 'GRAPHINDEX_EMBEDDING_MODEL', 'toc' => 'graph_index_toc', 'things' => 'sections'],
        'doc2json' => ['table' => 'doc2json_documents', 'words' => 'summary', 'item' => 'doc2json_document', 'embedding' => 'DOC2JSON_EMBEDDING_MODEL', 'toc' => null, 'things' => 'documents'],
    ];

    /** Everything that is made of a document, in the order in which it can be taken away */
    public const TABLES = ['enrichment_items', 'embeddings', 'chunks', 'full_documents', 'page_index_nodes', 'page_index_toc', 'graph_index_nodes', 'graph_index_toc', 'doc2json_documents'];

    /** @param array<string,mixed> $indexing how a knowledge base indexes @return array{table:string,words:string,item:string,embedding:?string,toc:?string,things:string} */
    public static function of(array $indexing): array
    {
        return self::ALL[self::name($indexing)];
    }

    public static function name(array $indexing): string
    {
        $name = $indexing['strategy'] ?? 'chunk_embed';

        return is_string($name) && isset(self::ALL[$name]) ? $name : 'chunk_embed';
    }

    /** @return list<string> the ways to search in it, the usual one first */
    public static function methods(array $indexing): array
    {
        return self::name($indexing) === 'page_index' ? ['tree_search'] : ['hybrid', 'vector_search', 'full_text'];
    }

    /** @return list<string> */
    public static function tables(): array
    {
        return array_column(self::ALL, 'table');
    }
}
