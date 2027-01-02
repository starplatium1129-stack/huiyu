#include <stdint.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <sys/stat.h>
#endif

typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;
typedef void (*sqlite3_destructor_type)(void *);

#define SQLITE_OK 0
#define SQLITE_NULL 5
#define SQLITE_OPEN_READONLY 0x00000001
#define SQLITE_OPEN_READWRITE 0x00000002
#define SQLITE_OPEN_CREATE 0x00000004
#define SQLITE_OPEN_NOMUTEX 0x00008000
#define SQLITE_TRANSIENT ((sqlite3_destructor_type)-1)

extern int sqlite3_open_v2(const char *filename, sqlite3 **ppDb, int flags, const char *zVfs);
extern int sqlite3_close_v2(sqlite3 *db);
extern int sqlite3_busy_timeout(sqlite3 *db, int ms);
extern int sqlite3_exec(sqlite3 *db, const char *sql, int (*callback)(void *, int, char **, char **), void *arg, char **errmsg);
extern void sqlite3_free(void *ptr);
extern int sqlite3_prepare_v2(sqlite3 *db, const char *zSql, int nByte, sqlite3_stmt **ppStmt, const char **pzTail);
extern int sqlite3_finalize(sqlite3_stmt *pStmt);
extern int sqlite3_reset(sqlite3_stmt *pStmt);
extern int sqlite3_clear_bindings(sqlite3_stmt *pStmt);
extern int sqlite3_bind_text(sqlite3_stmt *pStmt, int idx, const char *val, int nBytes, sqlite3_destructor_type dtor);
extern int sqlite3_bind_blob(sqlite3_stmt *pStmt, int idx, const void *val, int nBytes, sqlite3_destructor_type dtor);
extern int sqlite3_bind_null(sqlite3_stmt *pStmt, int idx);
extern int sqlite3_bind_int64(sqlite3_stmt *pStmt, int idx, int64_t val);
extern int sqlite3_step(sqlite3_stmt *pStmt);
extern int sqlite3_column_type(sqlite3_stmt *pStmt, int col);
extern int64_t sqlite3_column_int64(sqlite3_stmt *pStmt, int col);
extern int sqlite3_column_bytes(sqlite3_stmt *pStmt, int col);
extern const unsigned char *sqlite3_column_text(sqlite3_stmt *pStmt, int col);
extern const void *sqlite3_column_blob(sqlite3_stmt *pStmt, int col);
extern const char *sqlite3_errmsg(sqlite3 *db);

static int32_t configure_connection(sqlite3 *db, int is_ro) {
    sqlite3_busy_timeout(db, 10000);
    // Keep PRAGMA mmap_size=0 on Windows so catalog replacement never hits ERROR_USER_MAPPED_FILE.
    // Match runtime-rs Catalog::open_readonly / Catalog::connected (PRAGMA foreign_keys=ON + synchronous=FULL for RW).
    const char *sql = is_ro
        ? "PRAGMA query_only=ON; PRAGMA cache_size=-16384; PRAGMA mmap_size=0; PRAGMA temp_store=MEMORY;"
        : "PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA cache_size=-16384; PRAGMA mmap_size=0; PRAGMA temp_store=MEMORY;";
    char *err = NULL;
    int rc = sqlite3_exec(db, sql, NULL, NULL, &err);
    if (err != NULL) {
        sqlite3_free(err);
    }
    return (int32_t)rc;
}

int32_t huiyu_sqlite_open_ro(const char *path, uint64_t *out_db) {
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX, NULL);
    if (rc != SQLITE_OK) {
        if (db != NULL) {
            sqlite3_close_v2(db);
        }
        *out_db = 0;
        return (int32_t)rc;
    }
    configure_connection(db, 1);
    *out_db = (uint64_t)(uintptr_t)db;
    return SQLITE_OK;
}

int32_t huiyu_sqlite_open_rw(const char *path, uint64_t *out_db) {
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX, NULL);
    if (rc != SQLITE_OK) {
        if (db != NULL) {
            sqlite3_close_v2(db);
        }
        *out_db = 0;
        return (int32_t)rc;
    }
    configure_connection(db, 0);
    *out_db = (uint64_t)(uintptr_t)db;
    return SQLITE_OK;
}

int32_t huiyu_sqlite_open_rw_existing(const char *path, uint64_t *out_db) {
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOMUTEX, NULL);
    if (rc != SQLITE_OK) {
        if (db != NULL) {
            sqlite3_close_v2(db);
        }
        *out_db = 0;
        return (int32_t)rc;
    }
    configure_connection(db, 0);
    *out_db = (uint64_t)(uintptr_t)db;
    return SQLITE_OK;
}

int32_t huiyu_sqlite_close(uint64_t db_handle) {
    if (db_handle == 0) {
        return SQLITE_OK;
    }
    return (int32_t)sqlite3_close_v2((sqlite3 *)(uintptr_t)db_handle);
}

int32_t huiyu_sqlite_exec(uint64_t db_handle, const char *sql) {
    char *err = NULL;
    int rc = sqlite3_exec((sqlite3 *)(uintptr_t)db_handle, sql, NULL, NULL, &err);
    if (err != NULL) {
        sqlite3_free(err);
    }
    return (int32_t)rc;
}

int32_t huiyu_sqlite_prepare(uint64_t db_handle, const uint8_t *sql, int32_t sql_len, uint64_t *out_stmt) {
    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_prepare_v2((sqlite3 *)(uintptr_t)db_handle, (const char *)sql, (int)sql_len, &stmt, NULL);
    if (rc != SQLITE_OK) {
        *out_stmt = 0;
        return (int32_t)rc;
    }
    *out_stmt = (uint64_t)(uintptr_t)stmt;
    return SQLITE_OK;
}

int32_t huiyu_sqlite_finalize(uint64_t stmt_handle) {
    if (stmt_handle == 0) {
        return SQLITE_OK;
    }
    return (int32_t)sqlite3_finalize((sqlite3_stmt *)(uintptr_t)stmt_handle);
}

int32_t huiyu_sqlite_reset(uint64_t stmt_handle) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
    int rc = sqlite3_reset(stmt);
    sqlite3_clear_bindings(stmt);
    return (int32_t)rc;
}

int32_t huiyu_sqlite_bind_text(uint64_t stmt_handle, int32_t idx, const uint8_t *ptr, int32_t len) {
    return (int32_t)sqlite3_bind_text(
        (sqlite3_stmt *)(uintptr_t)stmt_handle,
        (int)idx,
        (const char *)ptr,
        (int)len,
        SQLITE_TRANSIENT
    );
}

int32_t huiyu_sqlite_bind_blob(uint64_t stmt_handle, int32_t idx, const uint8_t *ptr, int32_t len) {
    return (int32_t)sqlite3_bind_blob(
        (sqlite3_stmt *)(uintptr_t)stmt_handle,
        (int)idx,
        (const void *)ptr,
        (int)len,
        SQLITE_TRANSIENT
    );
}

int32_t huiyu_sqlite_bind_null(uint64_t stmt_handle, int32_t idx) {
    return (int32_t)sqlite3_bind_null((sqlite3_stmt *)(uintptr_t)stmt_handle, (int)idx);
}

int32_t huiyu_sqlite_bind_i64(uint64_t stmt_handle, int32_t idx, int64_t val) {
    return (int32_t)sqlite3_bind_int64((sqlite3_stmt *)(uintptr_t)stmt_handle, (int)idx, val);
}

int32_t huiyu_sqlite_step(uint64_t stmt_handle) {
    return (int32_t)sqlite3_step((sqlite3_stmt *)(uintptr_t)stmt_handle);
}

int64_t huiyu_sqlite_col_i64(uint64_t stmt_handle, int32_t col) {
    return sqlite3_column_int64((sqlite3_stmt *)(uintptr_t)stmt_handle, (int)col);
}

int32_t huiyu_sqlite_col_bytes(uint64_t stmt_handle, int32_t col) {
    return (int32_t)sqlite3_column_bytes((sqlite3_stmt *)(uintptr_t)stmt_handle, (int)col);
}

int32_t huiyu_sqlite_col_copy_text(uint64_t stmt_handle, int32_t col, uint8_t *dst, int32_t cap) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
    const unsigned char *txt = sqlite3_column_text(stmt, (int)col);
    int n = sqlite3_column_bytes(stmt, (int)col);
    if (txt == NULL || n <= 0) {
        return 0;
    }
    int copy_n = n < (int)cap ? n : (int)cap;
    if (copy_n > 0 && dst != NULL) {
        memcpy(dst, txt, (size_t)copy_n);
    }
    return (int32_t)n;
}

int32_t huiyu_sqlite_col_copy_blob(uint64_t stmt_handle, int32_t col, uint8_t *dst, int32_t cap) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
    const void *blob = sqlite3_column_blob(stmt, (int)col);
    int n = sqlite3_column_bytes(stmt, (int)col);
    if (blob == NULL || n <= 0) {
        return 0;
    }
    int copy_n = n < (int)cap ? n : (int)cap;
    if (copy_n > 0 && dst != NULL) {
        memcpy(dst, blob, (size_t)copy_n);
    }
    return (int32_t)n;
}

int32_t huiyu_sqlite_col_type(uint64_t stmt_handle, int32_t col) {
    return (int32_t)sqlite3_column_type((sqlite3_stmt *)(uintptr_t)stmt_handle, (int)col);
}

int32_t huiyu_sqlite_col_is_null(uint64_t stmt_handle, int32_t col) {
    return sqlite3_column_type((sqlite3_stmt *)(uintptr_t)stmt_handle, (int)col) == SQLITE_NULL ? 1 : 0;
}

int32_t huiyu_sqlite_errmsg(uint64_t db_handle, uint8_t *dst, int32_t cap) {
    if (db_handle == 0) {
        return 0;
    }
    const char *msg = sqlite3_errmsg((sqlite3 *)(uintptr_t)db_handle);
    if (msg == NULL) {
        return 0;
    }
    size_t n = strlen(msg);
    size_t copy_n = n < (size_t)cap ? n : (size_t)cap;
    if (copy_n > 0 && dst != NULL) {
        memcpy(dst, msg, copy_n);
    }
    return (int32_t)copy_n;
}

#ifdef _WIN32
static int utf8_to_wide(const char *path, wchar_t *wbuf, int wcap) {
    if (path == NULL || path[0] == '\0') {
        return 0;
    }
    return MultiByteToWideChar(CP_UTF8, 0, path, -1, wbuf, wcap);
}

int32_t huiyu_sqlite_file_stat(const char *path, uint64_t *out_stat2) {
    wchar_t wbuf[1024];
    if (utf8_to_wide(path, wbuf, 1024) <= 0) {
        return -1;
    }
    WIN32_FILE_ATTRIBUTE_DATA info;
    if (!GetFileAttributesExW(wbuf, GetFileExInfoStandard, &info)) {
        return -2;
    }
    if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        return -3;
    }
    out_stat2[0] = ((uint64_t)info.ftLastWriteTime.dwHighDateTime << 32) | (uint64_t)info.ftLastWriteTime.dwLowDateTime;
    out_stat2[1] = ((uint64_t)info.nFileSizeHigh << 32) | (uint64_t)info.nFileSizeLow;
    return 0;
}

int32_t huiyu_sqlite_file_id(const char *path, uint64_t *out_id2) {
    wchar_t wbuf[1024];
    if (utf8_to_wide(path, wbuf, 1024) <= 0) {
        return -1;
    }
    HANDLE h = CreateFileW(
        wbuf,
        0,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
    if (h == INVALID_HANDLE_VALUE) {
        return -2;
    }
    BY_HANDLE_FILE_INFORMATION fi;
    BOOL ok = GetFileInformationByHandle(h, &fi);
    CloseHandle(h);
    if (!ok) {
        return -3;
    }
    out_id2[0] = (uint64_t)fi.dwVolumeSerialNumber;
    out_id2[1] = ((uint64_t)fi.nFileIndexHigh << 32) | (uint64_t)fi.nFileIndexLow;
    return 0;
}
#else
int32_t huiyu_sqlite_file_stat(const char *path, uint64_t *out_stat2) {
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) {
        return -2;
    }
    out_stat2[0] = (uint64_t)st.st_mtime;
    out_stat2[1] = (uint64_t)st.st_size;
    return 0;
}

int32_t huiyu_sqlite_file_id(const char *path, uint64_t *out_id2) {
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) {
        return -2;
    }
    out_id2[0] = (uint64_t)st.st_dev;
    out_id2[1] = (uint64_t)st.st_ino;
    return 0;
}
#endif

#ifdef _WIN32
static volatile LONG64 g_sqlite_ro_cursor = 0;

uint64_t huiyu_sqlite_ro_slot_next(void) {
    LONG64 v = InterlockedIncrement64(&g_sqlite_ro_cursor) - 1;
    return ((uint64_t)v) & 3ULL;
}
#else
static uint64_t g_sqlite_ro_cursor = 0;

uint64_t huiyu_sqlite_ro_slot_next(void) {
    return __atomic_fetch_add(&g_sqlite_ro_cursor, 1ULL, __ATOMIC_RELAXED) & 3ULL;
}
#endif

