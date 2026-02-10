import winston from "winston";
import "winston-daily-rotate-file";

const logFormat = winston.format.combine(
  winston.format.timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
  winston.format.json()
);

export const logger = winston.createLogger({

    format: logFormat,
    transports: [
        
        // audit journal file
        new winston.transports.DailyRotateFile({
            level: "info",
            dirname: "logs/audit",
            filename: "%DATE%.log",
            datePattern: "YYYY-MM-DD",
            zippedArchive: true,
            maxSize: "20m",
            maxFiles: "30d"
        }),

        // error journal file
        new winston.transports.DailyRotateFile({
            level: "error",
            dirname: "logs/error",
            filename: "error-%DATE%.log",
            datePattern: "YYYY-MM-DD",
            zippedArchive: true,
            maxFiles: "90d"
        })
        
    ]
});


if (process.env.NODE_ENV !== "production")
{
    logger.add(new winston.transports.Console({
        format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
        )
    }));
}