package repository

import (
	"errors"
	"strings"
	"time"

	"github.com/dujiao-next/internal/constants"
	"github.com/dujiao-next/internal/models"

	"gorm.io/gorm"
)

// EmailVerifyCodeRepository 邮箱验证码数据访问接口
type EmailVerifyCodeRepository interface {
	Create(code *models.EmailVerifyCode) error
	GetLatest(email, purpose string) (*models.EmailVerifyCode, error)
	MarkVerified(id uint, verifiedAt time.Time) error
	IncrementAttempt(id uint) error
	BindUser(id, userID uint) error
	ListVerifiedByEmail(normalizedEmail string) ([]models.EmailVerifyCode, error)
	HasVerifiedOwner(userID uint, normalizedEmail string) (bool, error)
}

// GormEmailVerifyCodeRepository GORM 实现
type GormEmailVerifyCodeRepository struct {
	db *gorm.DB
}

// NewEmailVerifyCodeRepository 创建邮箱验证码仓库
func NewEmailVerifyCodeRepository(db *gorm.DB) *GormEmailVerifyCodeRepository {
	return &GormEmailVerifyCodeRepository{db: db}
}

// Create 创建验证码记录
func (r *GormEmailVerifyCodeRepository) Create(code *models.EmailVerifyCode) error {
	return r.db.Create(code).Error
}

// GetLatest 获取最新验证码记录
func (r *GormEmailVerifyCodeRepository) GetLatest(email, purpose string) (*models.EmailVerifyCode, error) {
	var record models.EmailVerifyCode
	if err := r.db.Where("email = ? AND purpose = ?", email, purpose).
		Order("sent_at desc, id desc").
		First(&record).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return &record, nil
}

// MarkVerified 标记验证码已验证
func (r *GormEmailVerifyCodeRepository) MarkVerified(id uint, verifiedAt time.Time) error {
	result := r.db.Model(&models.EmailVerifyCode{}).Where("id = ? AND verified_at IS NULL", id).Update("verified_at", verifiedAt)
	if result.Error == nil && result.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	return result.Error
}

// IncrementAttempt 增加验证次数
func (r *GormEmailVerifyCodeRepository) IncrementAttempt(id uint) error {
	return r.db.Model(&models.EmailVerifyCode{}).
		Where("id = ?", id).
		UpdateColumn("attempt_count", gorm.Expr("attempt_count + 1")).Error
}

// BindUser 只允许将已消费的验证码绑定到完成该操作的账号，重复绑定同一账号幂等。
func (r *GormEmailVerifyCodeRepository) BindUser(id, userID uint) error {
	if id == 0 || userID == 0 {
		return nil
	}
	result := r.db.Model(&models.EmailVerifyCode{}).
		Where("id = ? AND verified_at IS NOT NULL AND (user_id IS NULL OR user_id = ?)", id, userID).
		Update("user_id", userID)
	if result.Error == nil && result.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	return result.Error
}

// ListVerifiedByEmail 查询核验凭据元数据，避免读取验证码明文。
func (r *GormEmailVerifyCodeRepository) ListVerifiedByEmail(normalizedEmail string) ([]models.EmailVerifyCode, error) {
	var rows []models.EmailVerifyCode
	email := strings.ToLower(strings.TrimSpace(normalizedEmail))
	if email == "" {
		return rows, nil
	}
	err := r.db.Select("id", "email", "user_id", "purpose", "verified_at").Where("LOWER(TRIM(email)) = ? AND verified_at IS NOT NULL", email).
		Order("verified_at DESC, id DESC").Find(&rows).Error
	return rows, err
}

const adminEmailProofRevoked = "admin_email_revoked"

var mailboxProofPurposes = []string{constants.VerifyPurposeRegister, constants.VerifyPurposeChangeEmailNew, constants.VerifyPurposeReset, constants.VerifyPurposeTelegramBind}

// 当前归属从 user_id 索引定位。释放记录可以是旧版本产生的无主记录。
func verifiedOwnerReceipt(db *gorm.DB, userID uint, email string) *gorm.DB {
	releaseTime, revokeTime, proofTime := "verified_at", "created_at", "proof.verified_at"
	if db.Dialector.Name() == "sqlite" {
		// SQLite 历史时间可带不同的 UTC 偏移。同一毫秒内的释放优先。
		releaseTime, revokeTime, proofTime = "julianday(verified_at)", "julianday(created_at)", "julianday(proof.verified_at)"
	}
	cutoff := db.Model(&models.EmailVerifyCode{}).Select("1").
		Where("purpose = ? AND LOWER(TRIM(email)) = ? AND "+releaseTime+" >= "+proofTime, constants.VerifyPurposeChangeEmailOld, email)
	revoked := db.Model(&models.EmailVerifyCode{}).Select("1").
		Where("user_id = ? AND purpose = ? AND "+revokeTime+" >= "+proofTime, userID, adminEmailProofRevoked)
	return db.Model(&models.EmailVerifyCode{}).Table("email_verify_codes AS proof").Select("1").
		Where("proof.user_id = ? AND LOWER(TRIM(proof.email)) = ? AND proof.verified_at IS NOT NULL", userID, email).
		Where("proof.purpose IN ?", mailboxProofPurposes).
		Where("NOT EXISTS (?) AND NOT EXISTS (?)", cutoff, revoked).Limit(1)
}

func (r *GormEmailVerifyCodeRepository) HasVerifiedOwner(userID uint, normalizedEmail string) (bool, error) {
	var found bool
	err := r.db.Raw("SELECT EXISTS (?)", verifiedOwnerReceipt(r.db, userID, normalizedEmail)).Scan(&found).Error
	return found, err
}
