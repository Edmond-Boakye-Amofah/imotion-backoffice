import { MigrationInterface, QueryRunner } from "typeorm";

export class AddMessageToSessionActivityLog1781740800000 implements MigrationInterface {
    name = 'AddMessageToSessionActivityLog1781740800000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "session_activity_logs" ADD "message" character varying`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "session_activity_logs" DROP COLUMN "message"`);
    }
}
